/** Project the card at call time; an old card must never read the live list. */
import { listView } from "../view/plan.ts";
import type { DisplayDetails, DisplayRow, Task, TaskAction, TaskDetails, TaskMutationParams } from "./types.ts";

interface Selection { shown: Task[]; hidden?: number }
function selected(action: TaskAction, params: TaskMutationParams, tasks: Task[]): Selection {
	if (action === "list") return listView(tasks, params.status, params.includeDeleted);
	return { shown: affected(action, params, tasks) };
}
function affected(action: TaskAction, params: TaskMutationParams, tasks: Task[]): Task[] {
	switch (action) {
		case "create": return tasks.slice(-(params.tasks?.length ?? 1));
		case "get":
		case "update":
		case "delete": return tasks.filter(t => t.id === params.id);
		default: return [];
	}
}

function row(task: Task, subject: boolean): DisplayRow {
	const { id, status, uid, metadata, moved } = task;
	const result: DisplayRow = { id, status };
	if (uid !== undefined) result.uid = uid;
	if (subject) result.subject = task.subject;
	if (moved) result.moved = { to: moved.to };
	if (status === "completed" && task.handedOver) result.handedOver = { line: task.handedOver.line };
	// Keep the original time, not a localized label: the wait can expire between renders.
	if ((status === "pending" || status === "in_progress") && metadata) {
		const { waitsOn, until } = metadata;
		const wait = { ...(typeof waitsOn === "string" && { waitsOn }), ...(typeof until === "string" && { until }) };
		if (wait.waitsOn || wait.until) result.metadata = wait;
	}
	return result;
}

/** What a card kept from before 2026-12-13 shows, with the whole list in its details: a list named its completed todos then, and an old card must not change. */
export function legacyDetails(details: Omit<TaskDetails, "nextId">): DisplayDetails {
	const { action, params, tasks } = details, all = action === "list" && !params.status && !params.includeDeleted;
	return displayDetails(all ? { ...details, params: { ...params, includeDeleted: true }, tasks: tasks.filter(t => t.status !== "deleted" || t.moved) } : details);
}
export function displayDetails({ action, params, tasks, error, movePath }: Omit<TaskDetails, "nextId">): DisplayDetails {
	const details: DisplayDetails = { action, partial: true };
	if (movePath) details.movePath = movePath;
	if (error !== undefined) return { ...details, error };
	const { shown, hidden } = selected(action, params, tasks);
	if (hidden) details.hidden = hidden;
	if (shown.length) details.rows = shown.map(task => row(task, action === "list" || shown.length > 1));
	return details;
}

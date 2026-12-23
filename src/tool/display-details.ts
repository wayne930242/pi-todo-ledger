/** Project the card at call time; an old card must never read the live list. */
import { listView } from "../view/plan.ts";
import type { DisplayDetails, DisplayRow, Task, TaskAction, TaskDetails, TaskMutationParams } from "./types.ts";

function selected(action: TaskAction, params: TaskMutationParams, tasks: Task[]): Task[] {
	switch (action) {
		case "create": return tasks.slice(-(params.tasks?.length ?? 1));
		case "get":
		case "update":
		case "delete": return tasks.filter(t => t.id === params.id);
		case "list": return listView(tasks, params.status, params.includeDeleted).shown;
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

/** Legacy full details and current calls use exactly the same projection. */
export function displayDetails({ action, params, tasks, error, movePath }: Omit<TaskDetails, "nextId">): DisplayDetails {
	const details: DisplayDetails = { action, partial: true };
	if (movePath) details.movePath = movePath;
	if (error !== undefined) return { ...details, error };
	const shown = selected(action, params, tasks);
	if (shown.length) details.rows = shown.map(task => row(task, action === "list" || shown.length > 1));
	return details;
}

import type { Task } from "../tool/types.ts";

export function isOpen(task: Task): boolean {
	return task.status === "pending" || task.status === "in_progress";
}

/** The saved sequence is not the view: a prerequisite can temporarily appear earlier. */
export function bySavedOrder(a: Task, b: Task): number {
	if (a.order === b.order) return a.id - b.id;
	if (a.order === undefined) return 1;
	if (b.order === undefined) return -1;
	return a.order - b.order;
}

/** Multi-source search visits a shared dependency only once and retains a concrete refusal path. */
function prerequisitePath(open: ReadonlyMap<number, Task>, sources: readonly number[], target: number): string | undefined {
	const queue = [...sources];
	const parent = new Map<number, number | undefined>(sources.map(id => [id, undefined]));
	for (const id of queue) {
		for (const dep of open.get(id)!.blockedBy ?? []) {
			if (parent.has(dep) || !open.has(dep)) continue;
			parent.set(dep, id);
			if (dep === target) {
				const path: number[] = [];
				for (let n: number | undefined = dep; n !== undefined; n = parent.get(n)) path.push(n);
				return path.reverse().map(n => `#${n}`).join(" → ");
			}
			queue.push(dep);
		}
	}
}

/** Place the proposed tasks together. Never splice the journal's array or change a closed record. */
export function placeBefore(tasks: Task[], sources: readonly number[], target: number): Task[] | string {
	if (!Number.isSafeInteger(target) || target < 1) return "before must be a positive local task ID";
	const byId = new Map<number, Task>();
	for (const task of tasks) {
		if (byId.has(task.id)) return `before: ambiguous task ID #${task.id}`;
		byId.set(task.id, task);
	}
	const anchor = byId.get(target);
	if (!anchor) return `before: #${target} not found`;
	if (anchor.moved) return `before: #${target} was already moved`;
	if (!isOpen(anchor)) return `before: #${target} is ${anchor.status}`;
	const moving = new Set(sources);
	if (moving.has(target)) return `before: cannot place #${target} before itself`;
	const saved = tasks.filter(isOpen).sort(bySavedOrder);
	const open = new Map(saved.map(t => [t.id, t]));
	for (const id of sources) if (!open.has(id)) return `before: #${id} must remain open`;
	const path = prerequisitePath(open, sources, target);
	if (path) return `before: cannot precede a prerequisite (blockedBy: ${path})`;

	const sequence: number[] = [];
	for (const task of saved) {
		if (task.id === target) for (const id of sources) sequence.push(id);
		if (!moving.has(task.id)) sequence.push(task.id);
	}
	if (sequence.every((id, i) => id === saved[i].id)) return tasks;
	// Dense integer ranks cannot exhaust a gap. Reuse unchanged rows for the delta writer.
	const ranks = new Map(sequence.map((id, i) => [id, i + 1]));
	return tasks.map(task => {
		const order = ranks.get(task.id);
		return order === undefined || task.order === order ? task : { ...task, order };
	});
}

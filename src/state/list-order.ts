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

const PATH_END = 4;

/** Follow the concrete path back to its source, keeping only the IDs at either end. */
function describePath(parent: ReadonlyMap<number, number | undefined>, target: number): string {
	const ends: number[] = [];
	let omitted = 0;
	for (let id: number | undefined = target; id !== undefined; id = parent.get(id)) {
		if (ends.length === 2 * PATH_END) {
			ends.splice(PATH_END, 1);
			omitted++;
		}
		ends.push(id);
	}
	const labels = ends.reverse().map(id => `#${id}`);
	if (omitted) labels.splice(PATH_END, 0, `… (${omitted} omitted)`);
	return labels.join(" → ");
}

/** Multi-source search visits a shared dependency only once and retains a concrete refusal path. */
function prerequisitePath(open: ReadonlyMap<number, Task>, sources: readonly number[], target: number): string | undefined {
	const queue = [...sources];
	const parent = new Map<number, number | undefined>(sources.map(id => [id, undefined]));
	for (const id of queue) {
		for (const dep of open.get(id)!.blockedBy ?? []) {
			if (parent.has(dep) || !open.has(dep)) continue;
			parent.set(dep, id);
			if (dep === target) return describePath(parent, dep);
			queue.push(dep);
		}
	}
}

const STRIDE = 1024;
const LIMIT = Number.MAX_SAFE_INTEGER + 1; // exclusive on both sides

/** Try integer positions strictly between the neighboring ranks. Imported ranks need not be integers. */
function inGap(sequence: readonly Task[], from: number, to: number): Map<number, number> | undefined {
	const prev = sequence[from - 1]?.order;
	if (from > 0 && prev === undefined) return; // A ranked row cannot follow an unranked one.
	const left = Math.max(-LIMIT, Math.floor(prev ?? -Infinity));
	const right = Math.min(LIMIT, Math.ceil(sequence[to]?.order ?? Infinity));
	const count = to - from;
	const step = Math.min(STRIDE, Math.floor((right - left) / (count + 1)));
	if (step < 1) return;
	const first = left > -LIMIT ? left + step : right < LIMIT ? right - count * step : step;
	return new Map(sequence.slice(from, to).map((task, i) => [task.id, first + i * step]));
}

/** Initialize once. On later edits try the sources alone, then the shortest extension on either side. */
function positions(sequence: readonly Task[], start: number, end: number): Map<number, number> {
	if (sequence.some(task => task.order !== undefined)) {
		for (let extra = 0; start - extra >= 0 || end + extra <= sequence.length; extra++) {
			const left = start >= extra && inGap(sequence, start - extra, end);
			if (left) return left;
			const right = extra > 0 && end + extra <= sequence.length && inGap(sequence, start, end + extra);
			if (right) return right;
		}
	}
	// First placement: space the open rows out so the next insertion can usually leave them alone.
	return new Map(sequence.map((task, i) => [task.id, (i + 1) * STRIDE]));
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

	const sequence: Task[] = [];
	let start = 0;
	for (const task of saved) {
		if (task === anchor) {
			start = sequence.length;
			for (const id of sources) sequence.push(open.get(id)!);
		}
		if (!moving.has(task.id)) sequence.push(task);
	}
	if (sequence.every((task, i) => task === saved[i])) return tasks;
	const ranks = positions(sequence, start, start + sources.length);
	return tasks.map(task => {
		const order = ranks.get(task.id);
		return order === undefined || task.order === order ? task : { ...task, order };
	});
}

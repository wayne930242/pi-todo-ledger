import { heldBy } from "../state/handover.ts";
import { bySavedOrder, isOpen } from "../state/list-order.ts";
import { isGraph, type Task, type TaskStatus } from "../tool/types.ts";

export interface PlanRow {
	depth: number;
	graph?: Task["graph"];
	otherBlockers: number[];
	/** Closed blockers whose work another owner holds: the row waits on them too. */
	held: number[];
	/** A cross-edge interrupted the displayed branch; identify the parent explicitly. */
	resumeParent?: number;
}

const hasPosition = (task: Task) => isOpen(task) && task.order !== undefined;

/** Completed todos that nothing open waits on: a plain list counts them instead of printing them. A handed-over one that still holds an open todo stays. */
export function finishedOf(tasks: readonly Task[]): Set<Task> {
	const holding = new Set(tasks.flatMap(t => heldBy(t, tasks)));
	return new Set(tasks.filter(t => t.status === "completed" && !holding.has(t.id)));
}

/**
 * Project the whole open graph before filtering. Legacy lists retain their own grouping and storage order.
 * Without a status, finished todos are left out and counted in `hidden`; `everything` shows them and the deleted ones too.
 */
export function listView(tasks: readonly Task[], status?: TaskStatus, everything = false) {
	const positioned = tasks.some(hasPosition);
	const sequence = positioned ? [...planView(tasks).ordered, ...tasks.filter(t => !isOpen(t))] : tasks;
	const finished = status || everything ? new Set<Task>() : finishedOf(tasks);
	const shown = sequence.filter(t => (everything || t.status !== "deleted" || t.moved) && (!status || t.status === status) && !finished.has(t));
	return { positioned, shown, hidden: finished.size };
}

/**
 * Read-only projection shared by the widget and /todos. Edges to finished work don't indent a row.
 * `all` is the whole list, where `tasks` leaves out rows that hold others back.
 */
export function planView(tasks: readonly Task[], all: readonly Task[] = tasks) {
	const open = tasks.filter(isOpen).sort(bySavedOrder);
	const positioned = open.some(hasPosition);
	const graph = open[0]?.graph;
	const sharedGraph = isGraph(graph) && open.every(task => task.graph === graph) ? graph : undefined;
	const byId = new Map(open.map(task => [task.id, task]));
	const rows = new Map<number, PlanRow>();
	// Only the mutation and import paths enforce unique ids; don't traverse ambiguous legacy edges.
	if (byId.size !== open.length) return { ordered: open, sharedGraph, rows };
	const blockers = new Map<number, number[]>();
	const children = new Map<number, Task[]>();
	const roots: Task[] = [];
	for (const task of open) {
		const deps = (task.blockedBy ?? []).filter(id => byId.has(id));
		blockers.set(task.id, deps);
		if (positioned || !deps.length) roots.push(task);
		else {
			const siblings = children.get(deps[0]) ?? [];
			siblings.push(task);
			children.set(deps[0], siblings);
		}
	}

	// Without positions, walk first-parent subtrees as before. With positions, visit every open row
	// in saved order, advancing only its missing prerequisites. The original first parent still indents it.
	const ordered: Task[] = [];
	const reached = new Set<number>();
	const ancestry: number[] = [];
	const branches = roots.slice().reverse();
	while (branches.length) {
		const branch = branches.pop()!;
		const siblings = children.get(branch.id) ?? [];
		for (let i = siblings.length - 1; i >= 0; i--) branches.push(siblings[i]);
		const stack = [{ task: branch, emit: false }];
		while (stack.length) {
			const { task, emit } = stack.pop()!;
			const deps = blockers.get(task.id)!;
			if (!emit) {
				if (reached.has(task.id)) continue;
				reached.add(task.id);
				stack.push({ task, emit: true });
				const visit = positioned && deps.length > 1
					? [...deps].sort((a, b) => bySavedOrder(byId.get(a)!, byId.get(b)!)) : deps;
				for (let i = visit.length - 1; i >= 0; i--) {
					if (!reached.has(visit[i])) stack.push({ task: byId.get(visit[i])!, emit: false });
				}
				continue;
			}
			const parent = rows.get(deps[0]);
			const depth = parent ? parent.depth + 1 : 0;
			const resumeParent = parent && ancestry[depth - 1] !== deps[0] ? deps[0] : undefined;
			rows.set(task.id, {
				depth, otherBlockers: deps.slice(1), held: heldBy(task, all), resumeParent,
				graph: !depth && !sharedGraph && isGraph(task.graph) ? task.graph : undefined,
			});
			if (resumeParent !== undefined) ancestry.length = 0;
			ancestry.length = depth;
			ancestry[depth] = task.id;
			ordered.push(task);
		}
	}
	// Replay predates cycle checks. Never hide a historical row we couldn't place in a tree.
	for (const task of open) if (!rows.has(task.id)) ordered.push(task);
	return { ordered, rows, sharedGraph };
}

import type { Task } from "../tool/types.ts";

/**
 * Detect whether merging `newBlockedBy` into `taskId`'s `blockedBy` set would
 * introduce a cycle in the dependency graph.
 *
 * Pure of any module state; takes the existing `taskList` and the proposed
 * additions explicitly so the reducer can ask "would this update cycle?"
 * without mutating state first.
 */
export function detectCycle(taskList: readonly Task[], taskId: number, newBlockedBy: readonly number[]): boolean {
	const edges = new Map<number, number[]>();
	for (const t of taskList) {
		if (t.id === taskId) {
			const merged = new Set([...(t.blockedBy ?? []), ...newBlockedBy]);
			edges.set(t.id, [...merged]);
		} else {
			edges.set(t.id, t.blockedBy ? [...t.blockedBy] : []);
		}
	}

	// An edit can add a dependency and change placement in the same call, even on a long imported chain.
	const visiting = new Set<number>();
	const visited = new Set<number>();
	for (const root of edges.keys()) {
		if (visited.has(root)) continue;
		const stack = [{ id: root, exit: false }];
		while (stack.length) {
			const { id, exit } = stack.pop()!;
			if (exit) {
				visiting.delete(id);
				visited.add(id);
			} else if (!visited.has(id)) {
				if (visiting.has(id)) return true;
				visiting.add(id);
				stack.push({ id, exit: true });
				for (const dep of edges.get(id) ?? []) stack.push({ id: dep, exit: false });
			}
		}
	}
	return false;
}

/**
 * Build the inverse adjacency map: for each task `T`, which other tasks list
 * `T` in their `blockedBy`. Consumed by `selectShowTaskIds` (overlay gating)
 * and the `get` action's "blocks: #x, #y" suffix line.
 */
export function deriveBlocks(taskList: readonly Task[]): Map<number, number[]> {
	const blocks = new Map<number, number[]>();
	for (const t of taskList) {
		for (const dep of t.blockedBy ?? []) {
			const arr = blocks.get(dep) ?? [];
			arr.push(t.id);
			blocks.set(dep, arr);
		}
	}
	return blocks;
}

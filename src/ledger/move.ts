import { randomUUID } from "node:crypto";
import { withoutStrayHandover } from "../state/handover.ts";
import type { TaskState } from "../state/state.ts";
import type { ApplyResult } from "../state/state-reducer.ts";
import { detectCycle } from "../state/task-graph.ts";
import type { Task, TaskMutationParams } from "../tool/types.ts";
import { runnerResultError } from "./check.ts";
import { isMoveFile } from "./schema.ts";

// Pi formats its journal as <24-byte ISO timestamp>_<sessionId>.jsonl. Reserve those 31 bytes of NAME_MAX.
const MAX_DESTINATION_BYTES = 255 - Buffer.byteLength("2000-01-01T00-00-00-000Z_.jsonl");

export interface MoveFile {
	kind: "todo/move-v1";
	moveId: string;
	from: string;
	to: string;
	tasks: Task[];
}

/** Validate the file we will publish as well as every file we read. A schema alone cannot check graph identity. */
export function checkedMove(value: unknown): MoveFile {
	if (!isMoveFile(value)) throw new Error("not a todo/move-v1 file");
	const ids = new Set<number>(),
		uids = new Set<string>();
	for (const t of value.tasks) {
		const error = runnerResultError(t);
		if (error) throw new Error(error);
		if (t.status === "deleted" || t.moved) throw new Error(`move contains tombstone #${t.id}`);
		if (!Number.isSafeInteger(t.id) || ids.has(t.id)) throw new Error(`invalid or duplicate task id #${t.id}`);
		if (t.uid && uids.has(t.uid)) throw new Error(`duplicate task uid ${t.uid}`);
		ids.add(t.id);
		if (t.uid) uids.add(t.uid);
	}
	for (const t of value.tasks)
		for (const dep of t.blockedBy ?? []) {
			if (!ids.has(dep)) throw new Error(`#${t.id} blockedBy: #${dep} not in this move`);
		}
	if (detectCycle(value.tasks, value.tasks[0]!.id, [])) throw new Error("move dependencies contain a cycle");
	return value;
}

/** Reconstruct the transferable tasks solely from committed (or proposed) tombstones. */
function fileOf(tasks: Task[]): MoveFile {
	const { moveId, from, to } = tasks[0]!.moved!;
	return checkedMove({
		kind: "todo/move-v1",
		moveId,
		from,
		to,
		// Older receivers copy unknown fields. Keep positions on the tombstones, never on the wire, even on retry.
		tasks: tasks.map(({ moved, order: _sourceOrder, ...t }) => ({ ...t, status: moved!.status })),
	});
}

/** An exact retry of a committed move can recover its file. Only a fresh move has a commit to make. */
export function prepareMove(before: TaskState, from: string, params: TaskMutationParams): { file: MoveFile; change?: ApplyResult } {
	const { ids, to } = params;
	// SessionManager.newSession's exact-id syntax; a journal filename is never a move destination.
	if (typeof to !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(to) || /\.jsonl$/i.test(to)) {
		throw new Error("invalid destination: to must be an exact pi session id, not a journal path");
	}
	if (Buffer.byteLength(to) > MAX_DESTINATION_BYTES)
		throw new Error(`destination session id too long for pi journal filename (max ${MAX_DESTINATION_BYTES} bytes)`);
	if (!from || from === to) throw new Error("move requires a different destination session id (to)");
	if (!Array.isArray(ids) || !ids.length || ids.some((id) => !Number.isSafeInteger(id) || id < 1))
		throw new Error("move requires positive integer ids");
	const selected = new Set(ids);
	if (selected.size !== ids.length) throw new Error("duplicate move ids");
	const batch = before.tasks.filter((t) => selected.has(t.id)).sort((a, b) => a.id - b.id);
	if (batch.length !== ids.length || new Set(batch.map((t) => t.id)).size !== ids.length)
		throw new Error("move id not found or ambiguous");
	const prior = batch.find((t) => t.moved)?.moved;
	if (prior) {
		if (
			prior.from === from &&
			prior.to === to &&
			batch.every((t) => t.moved?.moveId === prior.moveId) &&
			!before.tasks.some((t) => t.moved?.moveId === prior.moveId && !selected.has(t.id))
		)
			return { file: fileOf(batch) };
		throw new Error("task already moved; only the original full batch and destination can recover its file");
	}
	if (batch.some((t) => t.status === "deleted")) throw new Error("cannot move a deleted task");
	const unblocked: number[] = [],
		at = new Date().toISOString(),
		moveId = randomUUID();
	const tasks = before.tasks.map((t) => {
		if (t.status === "deleted") return t;
		const moving = selected.has(t.id);
		const crossing = t.blockedBy?.filter((dep) => selected.has(dep) !== moving);
		let next = t;
		if (crossing?.length) {
			if (params.dropBlockers !== true)
				throw new Error(`#${t.id} blockedBy #${crossing[0]} crosses the move; include both ends or pass dropBlockers`);
			next = { ...t, blockedBy: t.blockedBy!.filter((dep) => selected.has(dep) === moving) };
			if (!next.blockedBy!.length) delete next.blockedBy;
			if (!moving) unblocked.push(t.id);
		}
		return moving ? { ...next, status: "deleted" as const, moved: { moveId, from, to, at, status: t.status } } : next;
	});
	const moved = tasks.filter((t) => selected.has(t.id)).sort((a, b) => a.id - b.id);
	return {
		file: fileOf(moved),
		change: { state: { ...before, tasks }, op: { kind: "move", taskIds: moved.map((t) => t.id), unblocked } },
	};
}

/** Append a checked file without guessing what a dependency or colliding uid meant. */
export function receiveMove(before: TaskState, self: string, value: unknown): ApplyResult {
	const file = checkedMove(value);
	if (file.to !== self || file.from === self) throw new Error("move destination does not match this session or equals its source");
	if (before.receivedMoves?.includes(file.moveId)) return { state: before, op: { kind: "received", moveId: file.moveId } };
	const batch = [...file.tasks].sort((a, b) => a.id - b.id);
	const ids = new Map(batch.map((t, i) => [t.id, before.nextId + i]));
	const nextId = before.nextId + batch.length;
	if (!Number.isSafeInteger(nextId) || before.nextId < 1 || before.tasks.some((t) => t.id >= before.nextId))
		throw new Error("invalid target nextId");
	const uids = new Set(before.tasks.map((t) => t.uid));
	// Positions belong to the source list. Append unranked tasks in the transfer's source-ID order.
	const added = batch.map(withoutStrayHandover).map(({ order: _sourceOrder, ...t }) => {
		if (t.uid && uids.has(t.uid)) throw new Error(`task uid ${t.uid} already exists in target`);
		return {
			...t,
			id: ids.get(t.id)!,
			origin: { session: file.from, id: t.id },
			...(t.blockedBy && { blockedBy: t.blockedBy.map((dep) => ids.get(dep)!) }),
		};
	});
	return {
		state: { ...before, nextId, tasks: [...before.tasks, ...added], receivedMoves: [...(before.receivedMoves ?? []), file.moveId] },
		op: { kind: "import", taskIds: added.map((t) => t.id) },
	};
}

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { TaskState } from "../state/state.ts";
import { withoutStrayHandover } from "../state/handover.ts";
import { newUid, withLegacyGraph } from "../state/state-reducer.ts";
import type { Check, Task } from "../tool/types.ts";
import { renderAnchor, runnerResultError } from "./check.ts";
import { isSnapshotV1 } from "./schema.ts";
import { readSessionSnapshot } from "./session-source.ts";

/** Where an import reads from: a snapshot file, or another session's latest snapshot entry. */
export interface ImportSource {
	path?: string;
	/** A full or unique-prefix session id, or a session `.jsonl` path. */
	session?: string;
	/** The importing session's id, never matched by `session`. */
	self: string;
}

/** Prepare the imported state without writing it; the caller holds the session lock. */
export async function readImport(before: TaskState, cwd: string, source: ImportSource, signal?: AbortSignal): Promise<TaskState> {
	if (before.tasks.length) throw new Error(`import needs an empty list; this list has ${before.tasks.length} tasks`);
	const { path, session } = source;
	if (path && session) throw new Error("import takes path or session, not both");
	let snapshot: unknown;
	if (session) snapshot = await readSessionSnapshot(session, cwd, source.self, signal);
	else if (!path) throw new Error("path or session required for import");
	else {
		const raw = await readFile(resolve(cwd, path), { encoding: "utf8", signal });
		try {
			snapshot = JSON.parse(raw);
		} catch {
			throw new Error("import file is not valid JSON");
		}
	}
	validateSnapshot(snapshot);
	const origin = snapshot.sessionId;
	const tasks = snapshot.tasks.map(withoutStrayHandover).map(task => withLegacyGraph(origin ? { ...task, origin: { session: origin } } : task));
	return { ...before, tasks, nextId: snapshot.nextId };
}

export function validateSnapshot(snapshot: unknown): asserts snapshot is import("./contract.ts").TodoSnapshotV1 {
	if (!isSnapshotV1(snapshot)) throw new Error("import file does not match the todo/v1 snapshot schema");
	const ids = new Set<number>();
	const uids = new Set<string>();
	for (const { id, uid } of snapshot.tasks) {
		if (ids.has(id)) throw new Error(`duplicate task id #${id}`);
		if (uid !== undefined) {
			if (uids.has(uid)) throw new Error(`duplicate task uid ${uid} (#${id})`);
			uids.add(uid);
		}
		if (snapshot.nextId <= id) throw new Error(`nextId must be greater than task id #${id}`);
		ids.add(id);
	}
	for (const task of snapshot.tasks) {
		const error = runnerResultError(task);
		if (error) throw new Error(error);
		for (const dep of task.blockedBy ?? []) {
			if (!ids.has(dep)) throw new Error(`#${task.id} blockedBy: #${dep} not found`);
		}
	}
}

/** One task an append adds. `blockedBy` holds 1-based positions of earlier items in the same batch, not list ids, so a batch has no cycle. */
export interface AppendItem {
	subject: string;
	description?: string;
	anchor?: string;
	/** The task's check; its `anchor` is rendered from it. */
	check?: Check;
	blockedBy?: number[];
	metadata?: Record<string, unknown>;
}

/**
 * The import path for a list that is not empty: `items` go after the existing tasks as pending tasks, numbered from `nextId`, their
 * positions in `blockedBy` rewritten into those ids, each with a fresh uid. Prepares the state without writing it; the caller holds
 * the session lock and commits it through the guarded import write, so the batch lands whole or not at all.
 */
export function prepareAppend(before: TaskState, items: readonly AppendItem[]): { state: TaskState; taskIds: number[] } {
	if (items.length === 0) throw new Error("append needs at least one task");
	const first = before.nextId;
	const uids = new Set(before.tasks.flatMap((t) => (t.uid ? [t.uid] : [])));
	const added = items.map((item, i): Task => {
		const id = first + i;
		let uid = newUid();
		while (uids.has(uid)) uid = newUid();
		uids.add(uid);
		const blockedBy = (item.blockedBy ?? []).map((position) => {
			if (!Number.isSafeInteger(position) || position < 1 || position > i) {
				throw new Error(`item ${i + 1} blockedBy: position ${position} is not an earlier item of this batch`);
			}
			return first + position - 1;
		});
		if (!item.subject.trim()) throw new Error(`item ${i + 1}: subject required`);
		if (item.anchor !== undefined && !item.anchor.trim()) throw new Error(`item ${i + 1}: anchor must be a non-empty string`);
		return {
			id,
			uid,
			subject: item.subject,
			status: "pending",
			...(item.description ? { description: item.description } : {}),
			...(blockedBy.length ? { blockedBy } : {}),
			...(item.metadata ? { metadata: structuredClone(item.metadata) } : {}),
			...(item.anchor !== undefined ? { anchor: item.anchor } : {}),
			...(item.check ? { check: structuredClone(item.check), anchor: renderAnchor(item.check) } : {}),
		};
	});
	const state = { ...before, tasks: [...before.tasks, ...added], nextId: first + added.length };
	if (!isSnapshotV1({ v: 1, tasks: added, nextId: state.nextId })) throw new Error("the appended tasks do not match the todo/v1 snapshot schema");
	for (const task of added) {
		const error = runnerResultError(task);
		if (error) throw new Error(error);
	}
	return { state, taskIds: added.map((t) => t.id) };
}

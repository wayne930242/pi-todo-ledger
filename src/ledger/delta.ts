/** Storage v2. The caller supplies one Pi branch, never a flattened session tree. No store access or I/O. */
import { isDeepStrictEqual } from "node:util";
import type { Task } from "../tool/types.ts";
import { DELTA_ENTRY_TYPE, SNAPSHOT_ENTRY_TYPE, type TodoDeltaV1, type TodoSnapshotV1 } from "./contract.ts";
import { isDeltaV1, isSnapshotV1 } from "./schema.ts";

export const MAX_DELTAS = 31;
/** Includes the checkpoint itself, intervening transcript entries, and the proposed delta. */
export const MAX_CHAIN_BYTES = 4 * 1024 * 1024;

/** A valid checkpoint may predate Pi's entry ids. It can be read but not extended with a delta. */
export interface LedgerHead {
	id?: string;
	snapshot: TodoSnapshotV1;
	depth: number;
}

export type LedgerRecord =
	| { customType: typeof SNAPSHOT_ENTRY_TYPE; data: TodoSnapshotV1 }
	| { customType: typeof DELTA_ENTRY_TYPE; data: TodoDeltaV1 };

interface Entry { type: "custom"; id?: unknown; customType: LedgerRecord["customType"]; data?: unknown }

export function isLedgerEntry(value: unknown): value is Entry {
	const e = value as Entry | undefined;
	return e?.type === "custom" && (e.customType === SNAPSHOT_ENTRY_TYPE || e.customType === DELTA_ENTRY_TYPE);
}

/** Full replacement, not a merge: a cleared owner, wait, receipt list or parent must stay cleared. */
function applyDelta(before: TodoSnapshotV1, data: TodoDeltaV1): TodoSnapshotV1 | undefined {
	const tasks = before.tasks.slice();
	const positions = new Map(tasks.map((t, i) => [t.id, i]));
	if (positions.size !== tasks.length) return undefined;
	const seen = new Set<number>();
	for (const task of data.changes) {
		if (seen.has(task.id)) return undefined;
		seen.add(task.id);
		const at = positions.get(task.id);
		if (at === undefined) tasks.push(task);
		else tasks[at] = task;
	}
	const { v, sessionId, nextId, receivedMoves, parent } = data;
	if (tasks.some(t => t.id >= nextId)) return undefined;
	// The checkpoint validated every retained task. $defs/delta validates replacements with that same $defs/task
	// and every header field with the snapshot rules. No need to revalidate the unchanged tasks at each step.
	return { v, sessionId, tasks, nextId, ...(receivedMoves && { receivedMoves }), ...(parent && { parent }) };
}

/** Step a chronological stream. An invalid record never advances the base, even when some of its tasks are valid. */
export function advanceLedger(previous: LedgerHead | undefined, entry: unknown): LedgerHead | undefined {
	if (!isLedgerEntry(entry)) return previous;
	const id = typeof entry.id === "string" && entry.id ? entry.id : undefined;
	if (entry.customType === SNAPSHOT_ENTRY_TYPE) {
		return isSnapshotV1(entry.data) ? { id, snapshot: entry.data, depth: 0 } : previous;
	}
	if (!id || !previous?.id || id === previous.id || previous.depth >= MAX_DELTAS) return previous;
	if (!isDeltaV1(entry.data) || entry.data.base !== previous.id) return previous;
	const snapshot = applyDelta(previous.snapshot, entry.data);
	return snapshot ? { id, snapshot, depth: previous.depth + 1 } : previous;
}

/** Walk back only to the nearest valid checkpoint. Keep the exact accepted entries for raw transfer verification. */
export function replayChain<T>(newestFirst: Iterable<T>): { head: LedgerHead; entries: T[] } | undefined {
	const deltas: T[] = [];
	for (const entry of newestFirst) {
		if (!isLedgerEntry(entry)) continue;
		if (entry.customType === DELTA_ENTRY_TYPE) {
			deltas.push(entry);
			continue;
		}
		let head = advanceLedger(undefined, entry);
		if (!head) continue;
		const entries: T[] = [entry];
		for (const delta of deltas.reverse()) {
			const next = advanceLedger(head, delta);
			if (next && next !== head) {
				entries.push(delta);
				head = next;
			}
		}
		return { head, entries };
	}
	return undefined;
}

export function* backwards<T>(branch: readonly T[]): IterableIterator<T> {
	for (let i = branch.length - 1; i >= 0; i--) yield branch[i];
}

/** A chronological branch, as returned by Pi's getBranch(). Inputs and returned task data are treated as immutable. */
export function replayLedger(branch: readonly unknown[]): LedgerHead | undefined {
	return replayChain(backwards(branch))?.head;
}

/** Compare only the extra bytes: task replacements and header fields occur verbatim in both records. */
function cheaper(base: string, omitted: Task[], changed: number): boolean {
	const extra = DELTA_ENTRY_TYPE.length - SNAPSHOT_ENTRY_TYPE.length + "changes".length - "tasks".length
		+ Buffer.byteLength(`,"base":${JSON.stringify(base)}`);
	let saved = omitted.length - (changed ? 0 : 1); // commas between tasks
	if (omitted.length * '{"id":1,"subject":"","status":"pending"}'.length + saved > extra) return true;
	for (const task of omitted) {
		saved += Buffer.byteLength(JSON.stringify(task));
		if (saved > extra) return true;
	}
	return false;
}

/** Encode an already prepared snapshot. Transfers and structural replacements are always independently readable. */
export function encodeLedger(snapshot: TodoSnapshotV1, previous?: LedgerHead, checkpoint = false, spanBytes?: number): LedgerRecord {
	const full = { customType: SNAPSHOT_ENTRY_TYPE, data: snapshot } as const;
	const { v, sessionId, tasks, nextId, receivedMoves, parent } = snapshot;
	if (checkpoint || !previous?.id || previous.depth >= MAX_DELTAS || !sessionId) return full;
	const prior = previous.snapshot;
	if (prior.sessionId !== sessionId || tasks.length < prior.tasks.length || nextId < prior.nextId ||
		Object.keys(snapshot).some(k => !["v", "sessionId", "tasks", "nextId", "receivedMoves", "parent"].includes(k)) ||
		!isDeepStrictEqual(prior.receivedMoves, receivedMoves)) return full;
	const changes: Task[] = [], omitted: Task[] = [];
	const seen = new Set<number>();
	for (const [i, task] of tasks.entries()) {
		const old = prior.tasks[i];
		if (seen.has(task.id) || task.id >= nextId || (old && old.id !== task.id)) return full;
		seen.add(task.id);
		if (task === old || isDeepStrictEqual(task, old)) omitted.push(task);
		else {
			if (task.moved || old?.moved) return full;
			changes.push(task);
		}
	}
	if (!cheaper(previous.id, omitted, changes.length)) return full;
	const data = { v, base: previous.id, changes, nextId, sessionId, ...(receivedMoves && { receivedMoves }), ...(parent && { parent }) };
	const delta = { customType: DELTA_ENTRY_TYPE, data } as const;
	// Reserve space for Pi's type, entry and parent ids (up to UUID length), timestamp and line feed.
	if (spanBytes !== undefined && spanBytes + Buffer.byteLength(JSON.stringify(delta)) + 256 > MAX_CHAIN_BYTES) return full;
	return delta;
}

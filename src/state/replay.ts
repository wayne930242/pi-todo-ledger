import { replayLedger, type LedgerHead } from "../ledger/delta.ts";
import { rememberHead } from "../ledger/journal.ts";
import { LEGACY_STATE_ENTRY_TYPE, type Task, type TaskDetails, type TaskStatus, TOOL_NAME } from "../tool/types.ts";
import { EMPTY_STATE, type ParentLink, type TaskState } from "./state.ts";
import { withLegacyGraph } from "./state-reducer.ts";

const TASK_STATUSES: ReadonlySet<unknown> = new Set<TaskStatus>(["pending", "in_progress", "completed", "deleted"]);

const optional = (value: unknown, valid: (v: unknown) => boolean): boolean => value === undefined || valid(value);
const isString = (v: unknown): boolean => typeof v === "string";

function isTask(value: unknown): value is Task {
	if (!value || typeof value !== "object") return false;
	const t = value as Record<string, unknown>;
	return (
		Number.isSafeInteger(t.id) &&
		typeof t.subject === "string" &&
		TASK_STATUSES.has(t.status) &&
		optional(t.description, isString) &&
		optional(t.activeForm, isString) &&
		optional(t.owner, isString) &&
		optional(t.order, Number.isFinite) &&
		optional(t.blockedBy, (v) => Array.isArray(v) && v.every((id) => Number.isSafeInteger(id))) &&
		optional(t.metadata, (v) => typeof v === "object" && v !== null)
	);
}

/**
 * Legacy records only (`rpiv-todo-state` entries and `todo` tool results), with
 * rpiv-todo's own rules; `todo/v1` data is checked against the published schema
 * by `isSnapshotV1`. Discriminator for `details` envelopes that match the
 * persisted `TaskDetails` shape, down to every task. Defensive — a snapshot from an older or corrupt
 * session (e.g. a `tasks[]` another extension truncated with a marker string)
 * is skipped whole, so replay keeps the last valid one.
 */
export function isTaskDetails(value: unknown): value is TaskDetails {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;
	return v.partial !== true && Array.isArray(v.tasks) && v.tasks.every(isTask) && Number.isSafeInteger(v.nextId);
}

/** Fresh `TaskState` from a persisted snapshot — deep-copies the tasks so replay never aliases branch data. */
export function stateOf(details: { tasks: Task[]; nextId: number; parent?: ParentLink }, receivedMoves?: string[]): TaskState {
	const parent = details.parent;
	return { tasks: structuredClone(details.tasks).map(withLegacyGraph), nextId: details.nextId,
		...(receivedMoves && { receivedMoves: [...receivedMoves] }),
		...(parent && typeof parent.session === "string" && typeof parent.item === "string" && { parent: { session: parent.session, item: parent.item } }) };
}

/** Normalize only after replay. In particular, transfer verification always sees raw persisted tasks. */
export function stateFromHead(head: LedgerHead): TaskState {
	const state = stateOf(head.snapshot, head.snapshot.receivedMoves);
	rememberHead(state, head);
	return state;
}

/**
 * Read the latest state on the current branch. Sources, in order of authority:
 *
 * 1. The newest valid checkpoint and its deltas (CONTRACT.md).
 * 2. `custom` entries of type `"rpiv-todo-state"` — written by rpiv-todo before
 *    this fork; read so a session started under rpiv-todo keeps its list.
 * 3. `toolResult` messages with `toolName === "todo"` — the `details` envelope,
 *    the only record in sessions older than either entry type.
 *
 * A higher source, once present, wins even when a lower one appears later on
 * the branch: entries are appended at commit time for every change, so a lower
 * source can only repeat or predate them. Invalid snapshots are skipped whole.
 * When no source exists, returns `EMPTY_STATE`.
 *
 * Pure of module state — `index.ts` writes the returned snapshot into the
 * store after this returns.
 */
export function replayFromBranch(ctx: { sessionManager: { getBranch(): Iterable<unknown> } }): TaskState {
	const entries = ctx.sessionManager.getBranch();
	const branch = Array.isArray(entries) ? entries : Array.from(entries);
	const head = replayLedger(branch);
	if (head) return stateFromHead(head);
	let fromToolResults: TaskDetails | undefined;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry: unknown = branch[i];
		if (!entry) continue;
		const e = entry as {
			type?: string;
			customType?: string;
			data?: unknown;
			message?: { role?: string; toolName?: string; details?: unknown };
		};
		if (e.type === "custom" && e.customType === LEGACY_STATE_ENTRY_TYPE && isTaskDetails(e.data)) return stateOf(e.data);
		if (e.type !== "message") continue;
		const msg = e.message;
		if (msg?.role !== "toolResult" || msg.toolName !== TOOL_NAME) continue;
		if (!fromToolResults && isTaskDetails(msg.details)) fromToolResults = msg.details;
	}
	return fromToolResults ? stateOf(fromToolResults) : { tasks: [...EMPTY_STATE.tasks], nextId: EMPTY_STATE.nextId };
}

/**
 * A writer that must commit onto the branch pi is on at this moment reads this, not the live slot: pi moves the leaf
 * before its `session_tree` handlers replay the slot.
 */
export const listOnBranch = replayFromBranch;

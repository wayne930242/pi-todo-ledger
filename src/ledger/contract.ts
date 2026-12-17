/**
 * The public bookkeeping contract (CONTRACT.md, schema/todo-v1.schema.json).
 *
 * Other extensions depend on these names and shapes, never on this package's
 * code: they replay checkpoints and deltas on the session branch, listen for
 * `todo:changed`, and register metadata validators with `todo:namespace`.
 * Changing anything here is a breaking change of the contract version.
 */

import type { ParentLink, TaskState } from "../state/state.ts";
import type { Phase } from "./check-status.ts";
import type { Task } from "../tool/types.ts";

export const CONTRACT_VERSION = 1;

/** Storage v2 adds delta entries. The checkpoint, events and guards still speak v1. */
export const STORAGE_VERSION = 2;
export const SNAPSHOT_ENTRY_TYPE = "todo/v1";
export const DELTA_ENTRY_TYPE = "todo/delta-v1";

/** Emitted on `pi.events` after every change and when a session's list is restored. */
export const CHANGED_EVENT = "todo:changed";

/** Emitted by other extensions on `pi.events` to register a metadata namespace validator. */
export const NAMESPACE_EVENT = "todo:namespace";

/** Emitted by other extensions on `pi.events` to register a change guard. */
export const GUARD_EVENT = "todo:guard";

/**
 * Emitted by this extension on `pi.events` when it loads, so namespace and
 * guard owners that loaded first register again.
 */
export const READY_EVENT = "todo:ready";

/** Data of a `todo/v1` session entry. */
export interface TodoSnapshotV1 {
	sessionId?: string;
	v: 1;
	tasks: Task[];
	nextId: number;
	receivedMoves?: string[];
	/** Set in a child session launched on a todo: that todo, in its launcher's session file. */
	parent?: ParentLink;
}

/** Complete task replacements and a replacement snapshot header, relative to one Pi entry. */
export interface TodoDeltaV1 extends Omit<TodoSnapshotV1, "tasks"> {
	sessionId: string;
	base: string;
	changes: Task[];
}

/**
 * Payload of `todo:changed`. It is open for extension: later releases add keys beside these, and readers ignore the keys they do not
 * know; `v` is its only version field.
 */
export interface TodoChangedEventV1 {
	v: 1;
	sessionId: string;
	tasks: Task[];
	/** The check phase of each task the change touched, by uid (a task without a uid is left out). */
	phases?: Record<string, Phase>;
}

/** Preflight notification only. A listener cannot turn this into a witness. */
export const ATTEMPT_EVENT = "todo:attempt";
export interface AttemptEvent {
	v: 1;
	session: string;
	sessionFile?: string;
	toolCallId: string;
	tool: "bash" | "MonitorCreate";
	command: string;
	core: string;
	checkout: string;
	head: string;
	serves: Array<{ uid: string; own: true; children: string[] } | { uid: string; own: false; parentFile: string }>;
}

/** Payload of `todo:ready`. */
export interface TodoReadyEventV1 {
	v: 1;
}

/** The kind of change a namespace validator is asked about. */
export type NamespaceOp = "create" | "update" | "delete" | "move";

/**
 * Returns a refusal reason, or `undefined` to accept. `value` is
 * `task.metadata[ns]` after the change (`undefined` when the change removes it);
 * `task` is a copy of the task as it would be committed.
 */
export type NamespaceValidator = (value: unknown, task: Task, op: NamespaceOp) => string | undefined;

/** Payload of `todo:namespace`. */
export interface TodoNamespaceEventV1 {
	v: 1;
	ns: string;
	/** Opt in to `op: "move"`; older validators see an ordinary deletion, without the move marker or wait fields. */
	moves?: true;
	validate: NamespaceValidator;
}

/** The `todo` actions that change the list, i.e. the calls a guard sees. */
export type GuardOp = "create" | "update" | "delete" | "clear" | "move";

/** What a guard is asked to judge: one call that would change the list. */
export interface TodoChangeV1 {
	op: GuardOp;
	/** The call's arguments, as the tool received them. */
	params: Record<string, unknown>;
	/** The whole list before the call. */
	before: Task[];
	/** The whole list as the call would commit it. */
	after: Task[];
	sessionId: string;
	cwd: string;
	/** Present on a valid `update` that changes nothing; `before` equals `after`. */
	noop?: true;
}

/** Returns, or resolves to, a refusal reason, or `undefined` to accept. */
export type GuardCheck = (change: TodoChangeV1) => string | undefined | Promise<string | undefined>;

/** Payload of `todo:guard`. */
export interface TodoGuardEventV1 {
	v: 1;
	id: string;
	/** Opt in to judging imported tasks from change.after. Absent: refuse imports. */
	imports?: true;
	/** Opt in to judging the batch removal and any dropped blocker edges. */
	moves?: true;
	check: GuardCheck;
}

/** How long a guard may take before its call is refused. */
export const GUARD_TIMEOUT_MS = 10_000;

/** Deep copy so listeners and entries never alias the live store. */
export function copyTasks(tasks: readonly Task[]): Task[] {
	return structuredClone(tasks) as Task[];
}

export function toSnapshot(state: TaskState, sessionId: string): TodoSnapshotV1 {
	return { v: CONTRACT_VERSION, sessionId, tasks: copyTasks(state.tasks), nextId: state.nextId,
		...(state.receivedMoves && { receivedMoves: [...state.receivedMoves] }),
		...(state.parent && { parent: { ...state.parent } }) };
}

export function toChangedEvent(sessionId: string, state: TaskState): TodoChangedEventV1 {
	return { v: CONTRACT_VERSION, sessionId, tasks: copyTasks(state.tasks) };
}

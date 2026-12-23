import { randomBytes } from "node:crypto";
import {
	type Evidence,
	type EvidenceInput,
	GRAPHS,
	isGraph,
	POINTS_MAX,
	POINTS_MIN,
	type Task,
	type TaskAction,
	type TaskMutationParams,
	type TaskStatus,
} from "../tool/types.ts";
import { applyCheck, checkInputError, checkOf, recordVerdict, renderAnchor, verdictInputError } from "../ledger/check.ts";
import { isTransitionValid } from "./invariants.ts";
import { placeBefore } from "./list-order.ts";
import type { TaskState } from "./state.ts";
import { detectCycle } from "./task-graph.ts";
import { validateWaitFields, withoutWait, withWaitFields } from "./wait-mark.ts";

/**
 * Reducer outcome. Closed tagged union — adding a new action requires extending
 * this union AND the response-envelope's `formatContent` switch (compiler-
 * enforced exhaustive). Mirrors the `Effect` pattern in
 * `packages/rpiv-ask-user-question/state/state-reducer.ts:14-30`.
 *
 * `error` carries the message in-band so callers can pattern-match on
 * `op.kind === "error"` without a side-channel boolean.
 */
export type Op =
	| { kind: "create"; taskIds: number[] }
	| { kind: "update"; id: number; fromStatus: TaskStatus; toStatus: TaskStatus; changed: boolean }
	| { kind: "delete"; id: number; subject: string }
	| { kind: "list"; statusFilter?: TaskStatus; includeDeleted: boolean }
	| { kind: "get"; task: Task }
	/** `taskIds`: the tasks an append added after the existing ones; absent when an import replaced an empty list. */
	| { kind: "import"; taskIds?: number[] }
	| { kind: "move"; taskIds: number[]; unblocked: number[] }
	| { kind: "received"; moveId: string }
	| { kind: "clear"; count: number }
	| { kind: "error"; message: string };

export interface ApplyResult {
	state: TaskState;
	op: Op;
}

/**
 * True when `op` changed the task state — the calls whose post-commit snapshot
 * must be persisted for replay. Reads (`list`/`get`), failures, and a no-effect
 * `update` leave state untouched. Exhaustive over `Op` (compiler-enforced), so a
 * new action must decide here whether it persists.
 */
export function changesState(op: Op): boolean {
	switch (op.kind) {
		case "create":
		case "delete":
		case "clear":
		case "import":
		case "move":
			return true;
		case "received":
			return false;
		case "update":
			return op.changed;
		case "list":
		case "get":
		case "error":
			return false;
	}
}

function errorResult(state: TaskState, message: string): ApplyResult {
	return { state, op: { kind: "error", message } };
}

/** Per-task create fields: on a batch they belong to each `tasks[]` item. */
const BATCH_ITEM_FIELDS = [
	"description",
	"activeForm",
	"blockedBy",
	"owner",
	"metadata",
	"points",
	"anchor",
	"check",
	"graph",
	"evidence",
	"waitsOn",
	"until",
] as const;

/**
 * Validate the ledger fields (`points`, `anchor`, `evidence`) of one create item or
 * update. Pi validates tool arguments against the schema first; these checks also
 * cover callers that reach the reducer without that validation.
 */
/** How far ahead of the call time an evidence `at` may lie, for clock skew between machines. */
export const EVIDENCE_FUTURE_TOLERANCE_MS = 5 * 60_000;

const GRAPH_ERROR = `graph must be ${GRAPHS.slice(0, -1).join(", ")}, or ${GRAPHS.at(-1)}`;

function validateLedgerFields(spec: TaskMutationParams, now: string, clearable = false): string | undefined {
	if (spec.graph !== undefined && !isGraph(spec.graph) && !(clearable && spec.graph === null)) {
		return clearable ? `${GRAPH_ERROR} (null clears)` : GRAPH_ERROR;
	}
	if (spec.points !== undefined) {
		const p = spec.points;
		if (typeof p !== "number" || !Number.isFinite(p) || p < POINTS_MIN || p > POINTS_MAX) {
			return `points must be a number from ${POINTS_MIN} to ${POINTS_MAX}`;
		}
	}
	if (spec.anchor !== undefined && (typeof spec.anchor !== "string" || !spec.anchor.trim())) {
		return "anchor must be a non-empty string";
	}
	if (spec.check !== undefined) {
		const error = checkInputError(spec.check);
		if (error) return error;
		if (spec.anchor !== undefined) return "set check or anchor, not both: anchor is rendered from check";
	}
	if (spec.verdict !== undefined) {
		if (!clearable) return "verdict is recorded with update, on a task that has a check";
		const error = verdictInputError(spec.verdict, now, EVIDENCE_FUTURE_TOLERANCE_MS);
		if (error) return error;
	}
	const waitError = validateWaitFields(spec, now, clearable);
	if (waitError) return waitError;
	if (spec.evidence !== undefined) {
		if (!Array.isArray(spec.evidence)) return "evidence must be a list";
		for (let i = 0; i < spec.evidence.length; i++) {
			const error = validateEvidenceInput(spec.evidence[i], now);
			if (error) return `evidence[${i}]: ${error}`;
		}
	}
	return undefined;
}

function validateEvidenceInput(value: unknown, now: string): string | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return "must be an object";
	const e = value as Record<string, unknown>;
	if (typeof e.command !== "string" || !e.command.trim()) return "command must be a non-empty string";
	if (e.result !== "pass" && e.result !== "fail") return 'result must be "pass" or "fail"';
	if (e.ref !== undefined && (typeof e.ref !== "string" || !e.ref || Array.from(e.ref).length > 64 || /\s/u.test(e.ref))) {
		return "ref must be a non-empty string of up to 64 characters without whitespace";
	}
	if (e.sha !== undefined && typeof e.sha !== "string") return "sha must be a string";
	if (e.at !== undefined && (typeof e.at !== "string" || Number.isNaN(Date.parse(e.at)))) {
		return "at must be an ISO 8601 time";
	}
	if (e.at !== undefined && Date.parse(e.at as string) > Date.parse(now) + EVIDENCE_FUTURE_TOLERANCE_MS) {
		return "at must not be in the future";
	}
	return undefined;
}

/** Stored evidence: only the contract fields, `at` normalized to ISO 8601 UTC and defaulting to the call time. */
function toEvidence(input: EvidenceInput, now: string): Evidence {
	return {
		command: input.command,
		...(input.ref !== undefined ? { ref: input.ref } : {}),
		...(input.sha !== undefined ? { sha: input.sha } : {}),
		result: input.result,
		at: input.at === undefined ? now : new Date(input.at).toISOString(),
	};
}

/**
 * Read a legacy `metadata.graph` holding a valid graph name as the task's `graph`,
 * unless the task names one itself. Metadata stays as it was, so readers of the
 * old key keep working and recorded history is not rewritten.
 */
export function withLegacyGraph(task: Task): Task {
	if (task.graph !== undefined) return task;
	const legacy = task.metadata?.graph;
	return isGraph(legacy) ? { ...task, graph: legacy } : task;
}

function asCreateItem(value: unknown): TaskMutationParams | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	return value as TaskMutationParams;
}

/** A fresh task uid: `t_` and ten random lowercase base32 characters. */
export function newUid(): string {
	return `t_${Array.from(randomBytes(10), byte => "abcdefghijklmnopqrstuvwxyz234567"[byte & 31]).join("")}`;
}

/** The check a create sets, rendered into its anchor, or why it is refused. */
function createdCheck(id: number, spec: TaskMutationParams, now: string): { check?: Task["check"] } | { error: string } {
	if (spec.check === undefined) return {};
	const outcome = applyCheck({ id, subject: "", status: "pending", ...(spec.metadata ? { metadata: spec.metadata } : {}) }, spec.check, now);
	return "error" in outcome ? outcome : { check: outcome.check };
}

function buildCreatedTask(id: number, spec: TaskMutationParams, subject: string, now: string): Task {
	const newTask: Task = {
		id,
		uid: newUid(),
		subject,
		status: "pending",
	};
	if (spec.description) newTask.description = spec.description;
	if (spec.activeForm) newTask.activeForm = spec.activeForm;
	if (spec.blockedBy?.length) newTask.blockedBy = [...spec.blockedBy];
	if (spec.owner) newTask.owner = spec.owner;
	const metadata = withWaitFields(spec.metadata ? { ...spec.metadata } : undefined, spec);
	if (metadata) newTask.metadata = metadata;
	if (spec.points !== undefined) newTask.points = spec.points;
	if (spec.anchor !== undefined) newTask.anchor = spec.anchor;
	const made = createdCheck(id, spec, now);
	if ("check" in made && made.check) {
		newTask.check = made.check;
		newTask.anchor = renderAnchor(made.check);
	}
	if (isGraph(spec.graph)) newTask.graph = spec.graph;
	if (spec.evidence?.length) newTask.evidence = spec.evidence.map((e) => toEvidence(e, now));
	return withLegacyGraph(newTask);
}

function validateCreateBlockedBy(
	state: TaskState,
	blockedBy: number[] | undefined,
	siblingIds: ReadonlySet<number>,
): string | undefined {
	if (!blockedBy?.length) return undefined;
	for (const dep of blockedBy) {
		if (siblingIds.has(dep)) {
			return `blockedBy: #${dep} is another item in this batch; create the prerequisite first, then the dependent with blockedBy`;
		}
		const depTask = state.tasks.find((t) => t.id === dep);
		if (!depTask) return `blockedBy: #${dep} not found`;
		if (depTask.status === "deleted") return `blockedBy: #${dep} is deleted`;
	}
	return undefined;
}

function sameNumberList(a: number[] | undefined, b: number[] | undefined): boolean {
	const x = a ?? [];
	const y = b ?? [];
	return x.length === y.length && x.every((v, i) => v === y[i]);
}

function sameRecord(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): boolean {
	return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Did this `update` change anything? Compares the task before/after the params
 * are applied. A no-effect update — `status` set to its current value, or any
 * field re-sent unchanged — returns false, letting the response envelope say
 * "No change" instead of "Updated #N". Without this, a no-op update is
 * indistinguishable from a real mutation, which can drive a model to re-issue
 * the same call in a loop.
 *
 * blockedBy is order-sensitive (the reducer preserves insertion order);
 * metadata round-trips through JSON persistence, so JSON-equality is the
 * operative notion of "changed".
 */
function taskChanged(before: Task, after: Task): boolean {
	return (
		before.subject !== after.subject ||
		before.status !== after.status ||
		before.description !== after.description ||
		before.activeForm !== after.activeForm ||
		before.owner !== after.owner ||
		before.points !== after.points ||
		before.anchor !== after.anchor ||
		JSON.stringify(before.check ?? null) !== JSON.stringify(after.check ?? null) ||
		before.graph !== after.graph ||
		(before.evidence?.length ?? 0) !== (after.evidence?.length ?? 0) ||
		!sameNumberList(before.blockedBy, after.blockedBy) ||
		!sameRecord(before.metadata, after.metadata)
	);
}

/**
 * Pure reducer: (state, action, params) → (state, op). The response envelope (`tool/response-envelope.ts`) owns
 * formatting, the store (`state/store.ts`) owns commit.
 *
 * Validation is in-line: structural guards (`subject required`, `id required`,
 * `at least one mutable field`) plus state-aware checks (transition legality,
 * dangling/deleted blockedBy, self-block, cycles). Decision: validation stays
 * in-reducer.
 */
export function applyTaskMutation(
	state: TaskState,
	action: Exclude<TaskAction, "import" | "move">,
	params: TaskMutationParams,
	now: string = new Date().toISOString(),
): ApplyResult {
	const proposed = reduceTask(state, action, params, now);
	if (params.before === undefined || proposed.op.kind === "error") return proposed;
	const { op } = proposed;
	if (op.kind !== "create" && op.kind !== "update") return errorResult(state, "before requires create or update");
	// Validate against the resulting status and dependencies, but never commit an intermediate edit.
	const after = op.kind === "update" && !op.changed ? state : proposed.state;
	const tasks = placeBefore(after.tasks, op.kind === "create" ? op.taskIds : [op.id], params.before);
	if (typeof tasks === "string") return errorResult(state, tasks);
	if (tasks === after.tasks) return { state: after, op };
	return { state: { ...after, tasks }, op: op.kind === "update" ? { ...op, changed: true } : op };
}

function reduceTask(
	state: TaskState,
	action: Exclude<TaskAction, "import" | "move">,
	params: TaskMutationParams,
	now: string,
): ApplyResult {
	switch (action) {
		case "create": {
			const batch = params.tasks;

			if (Array.isArray(batch) && params.subject !== undefined) {
				return errorResult(state, "create requires subject or tasks[], not both");
			}

			if (Array.isArray(batch)) {
				// Each item carries its own fields; a top-level one would apply to no item.
				const topLevel = BATCH_ITEM_FIELDS.filter((field) => params[field] !== undefined);
				if (topLevel.length) {
					return errorResult(
						state,
						`create with tasks[] takes ${topLevel.join(", ")} on each item, not at the top level`,
					);
				}
				if (batch.length === 0) {
					return errorResult(state, "tasks[] must be non-empty");
				}
				const items: Array<{ spec: TaskMutationParams; subject: string }> = [];
				for (let i = 0; i < batch.length; i++) {
					const spec = asCreateItem(batch[i]);
					const subject = spec?.subject;
					if (!spec || !subject?.trim()) {
						return errorResult(state, `tasks[${i}]: subject required for create`);
					}
					const ledgerError = validateLedgerFields(spec, now);
					if (ledgerError) return errorResult(state, `tasks[${i}]: ${ledgerError}`);
					const made = createdCheck(state.nextId + i, spec, now);
					if ("error" in made) return errorResult(state, `tasks[${i}]: ${made.error}`);
					items.push({ spec, subject });
				}
				const siblingIds = new Set(items.map((_, i) => state.nextId + i));
				for (const item of items) {
					const blockedError = validateCreateBlockedBy(state, item.spec.blockedBy, siblingIds);
					if (blockedError) return errorResult(state, blockedError);
				}
				const created = items.map((item, i) =>
					buildCreatedTask(state.nextId + i, item.spec, item.subject, now),
				);
				return {
					state: { ...state, tasks: [...state.tasks, ...created], nextId: state.nextId + created.length },
					op: { kind: "create", taskIds: created.map((t) => t.id) },
				};
			}

			if (!params.subject?.trim()) {
				return errorResult(state, "subject required for create");
			}
			const ledgerError = validateLedgerFields(params, now);
			if (ledgerError) return errorResult(state, ledgerError);
			const made = createdCheck(state.nextId, params, now);
			if ("error" in made) return errorResult(state, made.error);
			const blockedError = validateCreateBlockedBy(state, params.blockedBy, new Set());
			if (blockedError) return errorResult(state, blockedError);
			const newTask = buildCreatedTask(state.nextId, params, params.subject, now);
			return {
				state: { ...state, tasks: [...state.tasks, newTask], nextId: state.nextId + 1 },
				op: { kind: "create", taskIds: [newTask.id] },
			};
		}

		case "update": {
			if (params.id === undefined) return errorResult(state, "id required for update");
			const idx = state.tasks.findIndex((t) => t.id === params.id);
			if (idx === -1) return errorResult(state, `#${params.id} not found`);
			const current = state.tasks[idx];
			if (current.moved) return errorResult(state, `#${current.id} was already moved`);

			const hasMutation =
				params.before !== undefined ||
				params.subject !== undefined ||
				params.description !== undefined ||
				params.activeForm !== undefined ||
				params.status !== undefined ||
				params.owner !== undefined ||
				params.metadata !== undefined ||
				params.points !== undefined ||
				params.anchor !== undefined ||
				params.check !== undefined ||
				params.verdict !== undefined ||
				params.graph !== undefined ||
				params.waitsOn !== undefined ||
				params.until !== undefined ||
				(params.evidence && params.evidence.length > 0) ||
				(params.addBlockedBy && params.addBlockedBy.length > 0) ||
				(params.removeBlockedBy && params.removeBlockedBy.length > 0);
			if (!hasMutation)
				return errorResult(
					state,
					"update requires at least one mutable field: subject, description, activeForm, status, owner, metadata, points, anchor, check, verdict, graph, evidence, waitsOn, until, before, addBlockedBy, or removeBlockedBy",
				);
			const ledgerError = validateLedgerFields(params, now, true);
			if (ledgerError) return errorResult(state, ledgerError);
			if (params.anchor !== undefined && current.check) {
				return errorResult(state, `#${current.id}: its anchor is rendered from its check; update check instead`);
			}

			let newStatus = current.status;
			if (params.status !== undefined) {
				if (!isTransitionValid(current.status, params.status)) {
					return errorResult(state, `illegal transition ${current.status} → ${params.status}`);
				}
				newStatus = params.status;
			}

			let newBlockedBy = current.blockedBy ? [...current.blockedBy] : [];
			if (params.removeBlockedBy?.length) {
				const toRemove = new Set(params.removeBlockedBy);
				newBlockedBy = newBlockedBy.filter((dep) => !toRemove.has(dep));
			}
			if (params.addBlockedBy?.length) {
				for (const dep of params.addBlockedBy) {
					if (dep === current.id) return errorResult(state, `cannot block #${current.id} on itself`);
					const depTask = state.tasks.find((t) => t.id === dep);
					if (!depTask) return errorResult(state, `addBlockedBy: #${dep} not found`);
					if (depTask.status === "deleted") return errorResult(state, `addBlockedBy: #${dep} is deleted`);
					if (!newBlockedBy.includes(dep)) newBlockedBy.push(dep);
				}
				if (detectCycle(state.tasks, current.id, newBlockedBy)) {
					return errorResult(state, "addBlockedBy would create a cycle in the blockedBy graph");
				}
			}

			let newMetadata = current.metadata;
			if (params.metadata !== undefined) {
				const merged: Record<string, unknown> = { ...(current.metadata ?? {}) };
				for (const [k, v] of Object.entries(params.metadata)) {
					if (v === null) delete merged[k];
					else merged[k] = v;
				}
				newMetadata = Object.keys(merged).length ? merged : undefined;
			}
			newMetadata = withWaitFields(newMetadata, params);
			// Finishing a task ends its wait.
			if (newStatus === "completed" || newStatus === "deleted") newMetadata = withoutWait(newMetadata);

			const updated: Task = { ...current, status: newStatus };
			// Only a receipt closes a task as handed over (handover.ts), never this call.
			if (current.status !== "completed") delete updated.handedOver;
			if (params.subject !== undefined) updated.subject = params.subject;
			if (params.description !== undefined) updated.description = params.description;
			if (params.activeForm !== undefined) updated.activeForm = params.activeForm;
			if (params.owner !== undefined) updated.owner = params.owner;
			if (params.points !== undefined) updated.points = params.points;
			if (params.anchor !== undefined) updated.anchor = params.anchor;
			let check = current.check;
			if (params.check !== undefined) {
				const outcome = applyCheck(current, params.check, now);
				if ("error" in outcome) return errorResult(state, outcome.error);
				check = outcome.check;
			}
			if (params.verdict !== undefined) {
				const bound = newMetadata?.boundBranch !== undefined;
				const outcome = recordVerdict(current, check ?? checkOf(current)?.check, params.verdict, now, bound);
				if ("error" in outcome) return errorResult(state, outcome.error);
				check = outcome.check;
			}
			if (check && check !== current.check) {
				updated.check = check;
				updated.anchor = renderAnchor(check);
			}
			if (params.graph === null) delete updated.graph;
			else if (isGraph(params.graph)) updated.graph = params.graph;
			if (params.evidence?.length) {
				updated.evidence = [...(current.evidence ?? []), ...params.evidence.map((e) => toEvidence(e, now))];
			}
			if (newBlockedBy.length) updated.blockedBy = newBlockedBy;
			else delete updated.blockedBy;
			if (params.graph === null && isGraph(newMetadata?.graph)) {
				// Clearing the graph also clears the legacy key that load would read back as one.
				const { graph: _legacy, ...rest } = newMetadata;
				newMetadata = Object.keys(rest).length ? rest : undefined;
			}
			if (newMetadata === undefined) delete updated.metadata;
			else updated.metadata = newMetadata;

			const newTasks = [...state.tasks];
			newTasks[idx] = withLegacyGraph(updated);
			return {
				state: { ...state, tasks: newTasks },
				op: {
					kind: "update",
					id: updated.id,
					fromStatus: current.status,
					toStatus: newStatus,
					changed: taskChanged(current, newTasks[idx]),
				},
			};
		}

		case "list": {
			return {
				state,
				op: {
					kind: "list",
					includeDeleted: params.includeDeleted === true,
					...(params.status !== undefined ? { statusFilter: params.status } : {}),
				},
			};
		}

		case "get": {
			if (params.id === undefined) return errorResult(state, "id required for get");
			const task = state.tasks.find((t) => t.id === params.id);
			if (!task) return errorResult(state, `#${params.id} not found`);
			return { state, op: { kind: "get", task } };
		}

		case "delete": {
			if (params.id === undefined) return errorResult(state, "id required for delete");
			const idx = state.tasks.findIndex((t) => t.id === params.id);
			if (idx === -1) return errorResult(state, `#${params.id} not found`);
			const current = state.tasks[idx];
			if (current.status === "deleted") return errorResult(state, `#${current.id} is already deleted`);
			const updated: Task = { ...current, status: "deleted" };
			const metadata = withoutWait(current.metadata);
			if (metadata) updated.metadata = metadata;
			else delete updated.metadata;
			const newTasks = [...state.tasks];
			newTasks[idx] = updated;
			return {
				state: { ...state, tasks: newTasks },
				op: { kind: "delete", id: updated.id, subject: updated.subject },
			};
		}

		case "clear": {
			const count = state.tasks.length;
			return {
				state: { ...state, tasks: [], nextId: 1 },
				op: { kind: "clear", count },
			};
		}
	}
}

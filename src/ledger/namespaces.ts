/**
 * Metadata namespace validators. Another extension owns `metadata.<ns>` by
 * emitting `todo:namespace` with a validator; the `todo` tool runs every
 * relevant validator before it commits a change and refuses the whole call on
 * the first refusal. Namespaces nobody registered pass unchecked.
 */

import { validateVoid } from "./void-completion.ts";
import type { Op } from "../state/state-reducer.ts";
import { WAIT_KEYS, withoutWait } from "../state/wait-mark.ts";
import type { TaskState } from "../state/state.ts";
import type { Task, TaskMutationParams } from "../tool/types.ts";
import { CONTRACT_VERSION, type NamespaceOp, type NamespaceValidator, NAMESPACE_EVENT } from "./contract.ts";

/** One task a call changes, with the metadata keys the call itself sets or removes. */
interface TaskChange {
	task: Task;
	op: NamespaceOp;
	touched: readonly string[];
	/** Pre-move task, before even crossing edges are removed. */
	original?: Task;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function metadataKeys(value: unknown): string[] {
	return isRecord(value) ? Object.keys(value) : [];
}

/**
 * The wait keys a call sets through its `waitsOn` and `until` fields, and those it removes: a `null`, or the end of the wait
 * (`ends`), removes a key only when the task had it (`had`).
 */
function waitKeys(spec: unknown, had: Record<string, unknown> | undefined = undefined, ends = false): string[] {
	return WAIT_KEYS.filter((key) => {
		const value = isRecord(spec) ? spec[key] : undefined;
		return typeof value === "string" || ((value === null || ends) && had !== undefined && key in had);
	});
}

/**
 * The tasks a committed `op` would create, update, or delete, read from the
 * reducer's proposed state. Reads, `clear`, errors, and no-effect updates
 * change no task and run no validator.
 */
export function changedTasks(op: Op, params: TaskMutationParams, next: TaskState, before?: TaskState): TaskChange[] {
	const find = (id: number) => next.tasks.find((t) => t.id === id);
	const had = (id: number) => before?.tasks.find((t) => t.id === id)?.metadata;
	// A placement can renumber other open rows. Their namespaces and event phases see each update once.
	const withRanks = (primary: TaskChange[]): TaskChange[] => {
		if (params.before === undefined || !before) return primary;
		const seen = new Set(primary.map(change => change.task.id));
		for (const [i, prev] of before.tasks.entries()) {
			const task = next.tasks[i];
			if (!seen.has(task.id) && prev.order !== task.order) primary.push({ task, op: "update", touched: [] });
		}
		return primary;
	};
	switch (op.kind) {
		case "import": {
			// An append judges only the tasks it adds; the list it extends was judged when each of them was written.
			const added = op.taskIds ? new Set(op.taskIds) : undefined;
			return next.tasks.filter((task) => !added || added.has(task.id)).map((task) => ({ task, op: "create", touched: [] }));
		}
		case "move": {
			const selected = new Set(op.taskIds), unblocked = new Set(op.unblocked);
			const originals = new Map(before?.tasks.map(t => [t.id, t]));
			return next.tasks.filter(t => selected.has(t.id) || unblocked.has(t.id)).map(task => ({
				task, op: selected.has(task.id) ? "move" : "update", touched: [], original: originals.get(task.id),
			}));
		}
		case "received": return [];
		case "create": {
			const items = Array.isArray(params.tasks) ? params.tasks : undefined;
			return withRanks(op.taskIds.flatMap((id, i) => {
				const task = find(id);
				const spec = items ? items[i] : params;
				return task ? [{ task, op: "create" as const, touched: [...metadataKeys(spec?.metadata), ...waitKeys(spec)] }] : [];
			}));
		}
		case "update": {
			const task = op.changed ? find(op.id) : undefined;
			const ends = op.toStatus === "completed" || op.toStatus === "deleted";
			return task ? withRanks([{ task, op: "update", touched: [...metadataKeys(params.metadata), ...waitKeys(params, had(op.id), ends)] }]) : [];
		}
		case "delete": {
			const task = find(op.id);
			return task ? [{ task, op: "delete", touched: waitKeys(params, had(op.id), true) }] : [];
		}
		case "list":
		case "get":
		case "clear":
		case "error":
			return [];
	}
}

export class NamespaceRegistry {
	private readonly validators = new Map<string, NamespaceValidator>();
	private readonly legacyDeletes = new Set<string>();
	/** Namespaces the ledger itself owns; no `todo:namespace` payload replaces their validator. */
	private readonly owned = new Set<string>();

	constructor() {
		this.own("void", validateVoid);
	}

	/** Register the ledger's own validator for `ns`. */
	own(ns: string, validate: NamespaceValidator): void {
		this.owned.add(ns);
		this.validators.set(ns, validate);
	}

	/**
	 * Handle a `todo:namespace` payload. A later registration of the same
	 * namespace replaces the earlier one. Returns the reason a malformed payload
	 * was ignored, or `undefined` when it registered.
	 */
	register(payload: unknown): string | undefined {
		if (!isRecord(payload)) return `${NAMESPACE_EVENT}: payload must be an object`;
		if (payload.v !== CONTRACT_VERSION) {
			return `${NAMESPACE_EVENT}: unsupported contract version ${String(payload.v)} (expected ${CONTRACT_VERSION})`;
		}
		if (typeof payload.ns !== "string" || !payload.ns.trim()) {
			return `${NAMESPACE_EVENT}: ns must be a non-empty string`;
		}
		if (typeof payload.validate !== "function") {
			return `${NAMESPACE_EVENT}: validate must be a function (ns "${payload.ns}")`;
		}
		if (this.owned.has(payload.ns)) return `${NAMESPACE_EVENT}: ns "${payload.ns}" is owned by pi-todo-ledger`;
		this.validators.set(payload.ns, payload.validate as NamespaceValidator);
		if (payload.moves === true) this.legacyDeletes.delete(payload.ns);
		else this.legacyDeletes.add(payload.ns);
		return undefined;
	}

	has(ns: string): boolean {
		return this.validators.has(ns);
	}

	/**
	 * Run the validators for each changed task: every registered namespace the
	 * task carries after the change, or that the call sets or removes. Returns
	 * the first refusal as `metadata.<ns> refused #<id>: <reason>`.
	 */
	check(changes: readonly TaskChange[]): string | undefined {
		if (this.validators.size === 0) return undefined;
		for (const { task, op, touched, original } of changes) {
			const namespaces = new Set([...metadataKeys(task.metadata), ...touched]);
			for (const ns of namespaces) {
				const validate = this.validators.get(ns);
				if (!validate) continue;
				const legacy = op === "move" && this.legacyDeletes.has(ns);
				const copy = structuredClone(legacy ? original ?? task : task);
				if (legacy) {
					copy.status = "deleted";
					delete copy.moved;
					const metadata = withoutWait(copy.metadata);
					if (metadata) copy.metadata = metadata;
					else delete copy.metadata;
				}
				let reason: unknown;
				try {
					reason = validate(copy.metadata?.[ns], copy, legacy ? "delete" : op);
				} catch (error) {
					reason = `validator threw: ${error instanceof Error ? error.message : String(error)}`;
				}
				if (typeof reason === "string" && reason.length > 0) {
					return `metadata.${ns} refused #${task.id}: ${reason}`;
				}
			}
		}
		return undefined;
	}
}

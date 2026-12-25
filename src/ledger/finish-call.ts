import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { applyTaskMutation, changesState, type ApplyResult } from "../state/state-reducer.ts";
import type { TaskState } from "../state/state.ts";
import { commitState, replaceState } from "../state/store.ts";
import { buildToolResult } from "../tool/response-envelope.ts";
import type { Task, TaskAction, TaskMutationParams } from "../tool/types.ts";
import type { GuardOp } from "./contract.ts";
import { appendLedger } from "./journal.ts";
import { emitChanged } from "./phase-event.ts";
import type { TransferJournal } from "./transfer-journal.ts";
import type { GuardRegistry } from "./guards.ts";
import { type BindingWriter, type CompletionGaps, headEvidenceRefusal } from "./head-evidence.ts";
import { reviewCheckSet } from "./check-set.ts";
import type { Witness } from "./witness.ts";
import type { ImpactFact } from "./impact.ts";
import { markBegan } from "./began.ts";
import { changedTasks, type NamespaceRegistry } from "./namespaces.ts";
import { dropRollups, writeRollup } from "./rollup.ts";

// If even the physical snapshot cannot be read back, no writer using this process's live slot may replace it.
const fenced = new Set<string>();
const rotating = new Set<string>();
export function holdForRotation(session: string, hold: boolean) {
	if (hold) rotating.add(session);
	else rotating.delete(session);
}
export const blockedWrite = (sid: string) => fenced.has(sid) ? "ledger writes blocked; restart pi with the recovered session journal"
	: rotating.has(sid) ? "ledger transfer pending; verify this rotation before writing" : undefined;

export const ABORTED = "call aborted; nothing changed";

export function refuse(action: TaskAction, input: TaskMutationParams, state: TaskState, message: string) {
	return { ...buildToolResult(action, input, state, { kind: "error", message }), isError: true };
}

/** What the ledger's own rules say of a change, before any change guard: the first refusal, and the notes its result carries. */
export interface LedgerVerdict {
	refusal?: string;
	/** With a completion refused by the head-evidence rule: what the check still lacks, as that rule checked it. */
	gaps?: CompletionGaps;
	notes: string[];
}

/**
 * The ledger's own judgement of a change that alters the list: the namespace validators, the commands a `todo` call sets, then the
 * head-evidence rule, which judges a completion on `runs` and `fails`. The commit boundary asks it before the change guards, and the
 * `todo:phase` query asks it of a would-be completion, so both give one answer.
 */
export async function ledgerVerdict(
	namespaces: NamespaceRegistry, sessionId: string, cwd: string, input: TaskMutationParams, before: TaskState, result: ApplyResult,
	writer: BindingWriter = "tool", runs?: () => readonly Witness[], fails?: () => readonly Witness[], impacts?: () => readonly ImpactFact[],
): Promise<LedgerVerdict> {
	let witnessNote: string | undefined;
	let gaps: CompletionGaps | undefined;
	// The commands a `todo` call sets must exist in the repository; a launch's own write sets no check.
	const set = writer === "tool" ? reviewCheckSet(result.op, before, result.state, input, cwd) : { notes: [] };
	const refusal =
		namespaces.check(changedTasks(result.op, input, result.state, before)) ??
		set.refusal ??
		(await headEvidenceRefusal(result.op, before, result.state, input, writer, runs, (note) => { witnessNote = note; }, fails, sessionId, (g) => { gaps = g; }, impacts));
	return { ...(refusal ? { refusal, ...(gaps ? { gaps } : {}) } : {}), notes: [...set.notes, ...(witnessNote ? [witnessNote] : [])] };
}

/** Shared commit boundary for tool calls and acknowledged Herdr launches. Caller holds the session lock. */
export function makeFinishCall(pi: ExtensionAPI, namespaces: NamespaceRegistry, guards: GuardRegistry) {
	return async (ctx: ExtensionContext, action: TaskAction, input: TaskMutationParams, before: TaskState, result: ApplyResult, signal?: AbortSignal, onOriginalBranch?: () => boolean, journal?: TransferJournal, writer: BindingWriter = "tool", runs?: () => readonly Witness[], fails?: () => readonly Witness[], impacts?: () => readonly ImpactFact[]) => {
		const { sessionManager, cwd } = ctx;
		const sessionId = sessionManager.getSessionId();
		const blocked = blockedWrite(sessionId);
		if (blocked && action !== "list" && action !== "get") return refuse(action, input, before, blocked);
		if (changesState(result.op)) result = { ...result, state: await markBegan(before, result.state, cwd) };
		const guardChange = {
			op: action === "import" ? "create" as const : action as GuardOp,
			params: input, before: before.tasks, after: result.state.tasks, sessionId, cwd,
		};
		const branchRefusal = () => refuse(action, input, before, `session branch changed during ${input.before === undefined ? "transfer" : "placement"}; retry on the intended branch`);
		if (onOriginalBranch && !onOriginalBranch()) return branchRefusal();
		if (!changesState(result.op)) {
			// A valid no-op update reaches guards, but writes no entry and emits no event.
			if (result.op.kind === "update") {
				const refusal = await guards.check({ ...guardChange, noop: true });
				if (refusal) return refuse(action, input, before, refusal);
				if (signal?.aborted) return refuse(action, input, before, ABORTED);
				if (onOriginalBranch && !onOriginalBranch()) return branchRefusal();
			}
			if (result.op.kind === "received") journal?.confirmRecorded(result.op.moveId, "target");
			// A no-op update can produce a new but equal reducer object. Keep the original with its ledger provenance.
			commitState(sessionId, result.op.kind === "update" ? before : result.state);
			return buildToolResult(action, input, result.state, result.op);
		}
		const preparedLeaf = sessionManager.getLeafId?.();
		const verdict = await ledgerVerdict(namespaces, sessionId, cwd, input, before, result, writer, runs, fails, impacts);
		const refusal = verdict.refusal ?? (await guards.check(guardChange));
		if (refusal) return refuse(action, input, before, refusal);
		if (signal?.aborted) return refuse(action, input, before, ABORTED);
		if (onOriginalBranch && !onOriginalBranch()) return branchRefusal();
		const checkpoint = !!journal || action === "clear" || (result.op.kind === "import" && !result.op.taskIds);
		const tail = journal?.checkCurrent();
		let appended = false;
		try {
			const snapshot = appendLedger(pi, sessionManager, before, result.state, checkpoint, preparedLeaf);
			appended = true;
			journal?.confirm(snapshot);
		} catch (error) {
			if (!journal || !tail) throw error;
			const reason = error instanceof Error ? error.message : String(error);
			let recovered = before;
			try {
				if (appended) recovered = journal.recoverState();
				else journal.verifyUnchangedAfterFailure(tail);
			} catch (repairError) {
				fenced.add(sessionId);
				const detail = repairError instanceof Error ? repairError.message : String(repairError);
				return refuse(action, input, before, `${reason}; journal recovery failed: ${detail}; ${blockedWrite(sessionId)}. Tell the user the journal needs repair before continuing.`);
			}
			commitState(sessionId, recovered);
			return refuse(action, input, recovered, reason);
		}
		if (action === "clear") replaceState(sessionId, result.state);
		else commitState(sessionId, result.state);
		const touched = changedTasks(result.op, input, result.state, before).map((c) => c.task);
		const judged = result.op.kind === "update" && runs && fails && impacts ? { id: result.op.id, runs, fails, impacts } : undefined;
		await emitChanged(pi, sessionId, result.state, touched, judged);
		// The nested ledger: a todo that closed takes its children's rollups with it; a child's own rollup follows its list.
		dropRollups(sessionId, before, result.state);
		await writeRollup(sessionId);
		const done = buildToolResult(action, input, result.state, result.op);
		const notes = verdict.notes;
		return notes.length ? { ...done, content: [...done.content, ...notes.map((text) => ({ type: "text" as const, text }))] } : done;
	};
}

export type FinishCall = ReturnType<typeof makeFinishCall>;

/** Append, commit and publish a prepared change in this tick: no await may come between the caller's read of `before` and this. Resolves once `todo:changed` went out. */
export function writeNow(pi: ExtensionAPI, ctx: ExtensionContext, before: TaskState, after: TaskState, touched: readonly Task[]): Promise<void> {
	const sessionId = ctx.sessionManager.getSessionId();
	appendLedger(pi, ctx.sessionManager, before, after);
	commitState(sessionId, after);
	// Published after the phase reads, in order with the session's other events; the write itself is done in this tick.
	return emitChanged(pi, sessionId, after, touched).catch((error) => {
		console.warn(`[pi-todo-ledger] a todo:changed listener threw: ${error instanceof Error ? error.message : String(error)}`);
	});
}

/**
 * The ledger's own bookkeeping of something that already happened (a run's spend, herdr-spend.ts), committed in the same tick its caller read `before` from the
 * session's live branch: an `update` judged by the namespace validators, appended to the branch, then published. Change guards are not asked: they are awaited, and
 * a write that awaits can land on a branch the session switched to meanwhile (pi moves the leaf before its `session_tree` handlers run). Returns the refusal, if any.
 */
export function makeCommitNow(pi: ExtensionAPI, namespaces: NamespaceRegistry) {
	return (ctx: ExtensionContext, input: TaskMutationParams, before: TaskState): string | undefined => {
		const sessionId = ctx.sessionManager.getSessionId();
		const blocked = blockedWrite(sessionId);
		if (blocked) return blocked;
		const result = applyTaskMutation(before, "update", input);
		if (result.op.kind === "error") return result.op.message;
		if (!changesState(result.op)) return undefined;
		const refusal = namespaces.check(changedTasks(result.op, input, result.state, before));
		if (refusal) return refusal;
		void writeNow(pi, ctx, before, result.state, changedTasks(result.op, input, result.state, before).map((c) => c.task));
		return undefined;
	};
}

export type CommitNow = ReturnType<typeof makeCommitNow>;

/**
 * todo tool + /todos command — thin registration shell (forked from rpiv-todo).
 *
 * Tool/command identity, schema, types, reducer, store, replay, response
 * envelope, selectors, and view formatters live in the layered modules under
 * `tool/`, `state/`, and `view/`. This file is the package-root registration
 * surface — it mirrors `packages/rpiv-ask-user-question/ask-user-question.ts`
 * which keeps the tool registration at the package root.
 *
 * Public re-exports below preserve the package-root import surface so that
 * `index.ts`, `todo-overlay.ts`, and the global `test/setup.ts` `beforeEach`
 * continue to import from `./todo.js`.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig, validateGuidanceFields } from "./config.ts";
import { ABORTED, type FinishCall, refuse } from "./ledger/finish-call.ts";
import { runningGuard } from "./ledger/guards.ts";
import { readImport } from "./ledger/import-snapshot.ts";
import type { TransferWriters } from "./ledger/transfer-writers.ts";
import { transfer } from "./ledger/transfer.ts";
import { branchWitness } from "./ledger/transfer-branch.ts";
import { failuresOn, witnessesOn } from "./ledger/witness.ts";
import { impactsOn } from "./ledger/impact.ts";
import { anchorChangeNote } from "./ledger/head-evidence.ts";
import { checkChangeNotes, checksSet } from "./ledger/check-set.ts";
import { checkFacts } from "./ledger/check-status.ts";
import { renderCheckBlock } from "./ledger/check-view.ts";
import { childrenView, completionProof, parentHeader } from "./ledger/nested-view.ts";
import { notePhaseSession } from "./ledger/phase-event.ts";
import { rollupLabel } from "./ledger/rollup-read.ts";
import { branchLabels, branchView } from "./ledger/branch-state.ts";
import type { Task } from "./tool/types.ts";
import { formatContent } from "./tool/response-envelope.ts";
import { formatStatusLabel, t } from "./state/i18n-bridge.ts";
import { selectTasksByStatus, selectTodoCounts, selectVisibleTasks } from "./state/selectors.ts";
import { applyTaskMutation, type ApplyResult } from "./state/state-reducer.ts";
import { withSessionLock } from "./state/session-lock.ts";
import { getRenderState, getState, sid } from "./state/store.ts";
import { todoHelp } from "./tool/help.ts";
import { prepareTodoArguments } from "./tool/normalize-params.ts";
import {
	COMMAND_NAME,
	ERR_REQUIRES_INTERACTIVE,
	MSG_NO_TODOS,
	type TaskAction,
	type TaskMutationParams,
	TOOL_LABEL,
	TOOL_NAME,
	TodoParamsSchema,
} from "./tool/types.ts";
import { formatPlanTaskLine, renderTodoCall, renderTodoResult } from "./view/format.ts";
import { finishedOf, listView, planView } from "./view/plan.ts";

// English fallbacks for localized /todos section headers — the box-drawing
// decoration is part of the localized string so translators can adjust spacing.
const SECTION_COMPLETED = "── Completed ──";

// ---------------------------------------------------------------------------
// Public re-exports — existing consumers (overlay, tests, index.ts) keep
// importing from `./todo.js`. New code may opt into deeper imports.
// ---------------------------------------------------------------------------

export { isTransitionValid } from "./state/invariants.ts";
export { applyTaskMutation } from "./state/state-reducer.ts";
export { __resetState, getNextId, getTodos, setActiveRenderSession, sid } from "./state/store.ts";
export { deriveBlocks, detectCycle } from "./state/task-graph.ts";
export type { Task, TaskAction, TaskDetails, TaskStatus } from "./tool/types.ts";
export { TOOL_NAME } from "./tool/types.ts";

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export const DEFAULT_PROMPT_SNIPPET = "Track multi-step work in a task list";
export const DEFAULT_PROMPT_GUIDELINES: string[] = [
	"Use todo for 3+ steps, user task lists or new instructions immediately. Skip trivial tasks and conversation.",
	"Start one task before work; complete it immediately when done, never in batches. For partial work, failures or unresolved errors keep it in_progress and create a blocker task.",
	"For external waits set waitsOn and, if known, until (ISO 8601). End early with waitsOn: null and until: null; a future until still holds the wait.",
];

export function registerTodoTool(pi: ExtensionAPI, finish: FinishCall, writers: TransferWriters): void {
	const guidance = validateGuidanceFields(loadConfig().guidance);
	pi.registerTool({
		name: TOOL_NAME,
		label: TOOL_LABEL,
		description: "Track multi-step work. create: subject or tasks:[{subject,...}]; create prerequisites first, then blockedBy IDs. update: id + changes (addBlockedBy/removeBlockedBy); status pending → in_progress with activeForm ('writing tests') → completed. delete tombstones. list defaults to open. Give each todo's completion criteria in check:{commands:['npm test'],verdicts:[{kind,text}]} (one command per entry; approval needs a verdict). waitsOn: monitor:<uuid> or loop:<uuid> alone (lowercase UUIDv4), or space-separated links car:<sha> train:<code> ticket:<id> todo:<uid> item:<p_id> release:<app>/<env>@<v> wait:<12hex>. All must land; no AND. Free text wakes nobody; until alone ends at its deadline. action:help, optional topic (check, evidence, waitsOn, move, import, etc.).",
		promptSnippet: guidance.promptSnippet ?? DEFAULT_PROMPT_SNIPPET,
		promptGuidelines: guidance.promptGuidelines ?? DEFAULT_PROMPT_GUIDELINES,
		parameters: TodoParamsSchema,
		// Undo a double-encoded tasks[] before Pi validates it (#244 shape).
		prepareArguments: prepareTodoArguments,

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (params.action === "help") return { content: [{ type: "text", text: todoHelp(params.topic) }], details: undefined };
			const sessionId = sid(ctx);
			// The `todo:phase` query reads this session's witnessed runs through its manager, as a completion here does.
			notePhaseSession(sessionId, ctx.sessionManager);
			const action = params.action as TaskAction;
			const input = params as TaskMutationParams;
			if (input.before !== undefined && action !== "create" && action !== "update") {
				return refuse(action, input, getState(sessionId), "before requires create or update");
			}
			if (action === "create" && Array.isArray(input.tasks) && input.tasks.some(item => item && typeof item === "object" && "before" in item)) {
				return refuse(action, input, getState(sessionId), "set before once at the top level for the whole batch");
			}
			if (action === "move" || (action === "import" && input.append === true)) {
				return (await transfer(ctx, action, input, signal, finish, writers)).tool;
			}
			// A guard reads `change.before` / `change.after`; calling `todo` for its own session would
			// wait on the queue its own call holds. Refuse at once, before queueing.
			const guardId = runningGuard(sessionId);
			if (guardId !== undefined) return refuse(action, input, getState(sessionId), `todo called from inside guard ${guardId}`);
			const enqueued = input.before === undefined ? undefined : branchWitness(ctx);
			return withSessionLock(sessionId, async () => {
				const before = getState(sessionId);
				if (enqueued && !enqueued()) return refuse(action, input, before, "session branch changed while placement was queued");
				const onBranch = enqueued && branchWitness(ctx);
				// A call aborted while it waited in the queue, or while its guards ran, commits nothing.
				if (signal?.aborted) return refuse(action, input, before, ABORTED);
				let result: ApplyResult;
				if (action === "import") {
					try {
						result = { state: await readImport(before, ctx.cwd, { path: input.path, session: input.session, self: sessionId }, signal), op: { kind: "import" } };
					} catch (error) {
						return refuse(action, input, before, signal?.aborted ? ABORTED : String(error instanceof Error ? error.message : error));
					}
				} else {
					result = applyTaskMutation(before, action, input);
					if (onBranch && result.op.kind === "error") return refuse(action, input, before, result.op.message);
				}
				// A completion of a bound todo counts this session's witnessed runs, read from the branch when it is judged, and those of the
				// children launched on it, read from their session files (Boss decision 7).
				const target = action === "update" ? before.tasks.find((t) => t.id === input.id) : undefined;
				const proof = completionProof(ctx, target);
				const done = await finish(ctx, action, input, before, result, signal, onBranch, undefined, "tool", proof.runs, proof.fails, proof.impacts);
				if (("isError" in done && done.isError) || done.details.error) return done;
				const after = getState(sessionId);
				const notes: string[] = [];
				if (action === "update") {
					// The commit boundary supplied the proof of completion; an anchor or check edit has its own notice.
					const prev = before.tasks.find((t) => t.id === input.id), next = after.tasks.find((t) => t.id === input.id);
					const note = anchorChangeNote(prev, next);
					if (note) notes.push(note);
					notes.push(...checkChangeNotes(prev, next));
				}
				// A call that sets a check, records a verdict, or gets a task carries the check's instructions.
				const shown = result.op.kind === "get" ? [result.op.task.id]
					: result.op.kind === "update" && input.verdict !== undefined ? [result.op.id]
					: checksSet(result.op, before, after, input).map(({ next }) => next.id);
				for (const id of shown) {
					const task = after.tasks.find((t) => t.id === id);
					const proof = completionProof(ctx, task);
					const facts = task && (await checkFacts(task, proof.runs(), proof.fails(), proof.impacts(), true));
					const block = task && facts && renderCheckBlock(task, facts, ctx.cwd);
					if (block) notes.push(block);
				}
				// The nested ledger: `get` expands a launched todo's children on demand; `list` shows one rollup line per launched todo.
				let content = done.content;
				// A bound todo shows its branch's state (unpushed, pushed, merged, deleted), read lazily and cached (branch-state.ts).
				if (result.op.kind === "get") {
					const branch = await branchView(result.op.task);
					if (branch) notes.push(branch);
					const kidsView = await childrenView(result.op.task);
					if (kidsView) notes.push(kidsView);
				}
				if (result.op.kind === "list") {
					const branches = await branchLabels(listView(after.tasks, result.op.statusFilter, result.op.includeDeleted).shown);
					const label = (t: Task) => [rollupLabel(sessionId, t, true), branches.get(t.id)].filter(Boolean).join("\n    ") || undefined;
					if (after.tasks.some((t) => label(t))) content = [{ type: "text" as const, text: formatContent(result.op, after, label) }, ...content.slice(1)];
				}
				// A child's list and get open with its parent item, read-only.
				const header = result.op.kind === "list" || result.op.kind === "get" ? await parentHeader(sessionId, after, ctx.cwd, witnessesOn(ctx), failuresOn(ctx), impactsOn(ctx)) : undefined;
				if (header) content = [{ type: "text" as const, text: header }, ...content];
				return notes.length || content !== done.content ? { ...done, content: [...content, ...notes.map((text) => ({ type: "text" as const, text }))] } : done;
			});
		},

		// renderCall reflects the FOREGROUND slot, not the calling session's. Pi's
		// `ToolRenderContext` carries no session identity (no sessionManager/sessionId),
		// so this ctx-less hook cannot re-key by caller. For the foreground session's
		// own transcript that is exactly right. A detached/child call rendered in the
		// lane-transcript viewer whose task lives only in the child's slot misses the
		// foreground lookup and falls back to `#<id>` (see renderTodoCall). That is the
		// safe outcome: per-session ids restart at 1, so searching sibling slots could
		// surface the WRONG subject — the `#<id>` fallback is intentional, not a gap.
		renderCall(args, theme, _context) {
			return renderTodoCall(args as never, theme, getRenderState());
		},

		renderResult(result, _opts, theme, context) {
			return renderTodoResult(result, theme, context?.isError);
		},
	});
}

// ---------------------------------------------------------------------------
// /todos slash command
// ---------------------------------------------------------------------------

export function registerTodosCommand(pi: ExtensionAPI): void {
	pi.registerCommand(COMMAND_NAME, {
		description: "Show the current branch's plan by dependency, with the number of completed todos; /todos all lists them too",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify(t("command.requires_interactive", ERR_REQUIRES_INTERACTIVE), "error");
				return;
			}
			const state = getState(sid(ctx));
			const visible = selectVisibleTasks(state);
			if (visible.length === 0) {
				ctx.ui.notify(t("command.no_todos", MSG_NO_TODOS), "info");
				return;
			}
			const { completed } = selectTasksByStatus(state);
			const plan = planView(visible);
			const counts = selectTodoCounts(state);

			const header: string[] = [];
			if (counts.completed > 0) header.push(`${counts.completed}/${counts.total} ${formatStatusLabel("completed")}`);
			if (counts.inProgress > 0) header.push(`${counts.inProgress} ${formatStatusLabel("in_progress")}`);
			if (counts.pending > 0) header.push(`${counts.pending} ${formatStatusLabel("pending")}`);

			if (plan.sharedGraph) header.push(plan.sharedGraph);
			const lines = [header.join(" · ")];
			for (const task of plan.ordered) lines.push(`  ${formatPlanTaskLine(task, ctx.ui.theme, true, plan.rows.get(task.id))}`);
			const finished = args.trim() === "all" ? new Set<Task>() : finishedOf(state.tasks);
			const listed = completed.filter((task) => !finished.has(task));
			if (completed.length) lines.push(t("command.section.completed", SECTION_COMPLETED));
			for (const task of listed) lines.push(`  ${formatPlanTaskLine(task, ctx.ui.theme, true)}`);
			if (finished.size) lines.push(`  ${finished.size} · /todos all`);

			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}

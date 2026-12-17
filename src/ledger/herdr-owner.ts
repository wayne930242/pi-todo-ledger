import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { withSessionLock } from "../state/session-lock.ts";
import { applyTaskMutation } from "../state/state-reducer.ts";
import { getState, listGeneration, sid } from "../state/store.ts";
import { sanitizeTerminalText } from "../tool/sanitize.ts";
import type { FinishCall } from "./finish-call.ts";
import { commonDirOf, configuredBase, GitReadError, launchBranch } from "./git-branch.ts";
import { runningGuard } from "./guards.ts";
import { ANCHOR_MUST_NAME_A_COMMAND, BOUND_BRANCH, boundBranchOf, rebindRefusal } from "./head-evidence.ts";
import { anchorParts, failuresOn, witnessesOn } from "./witness.ts";
import { launchVerdict } from "./check-launch.ts";
import { recordLaunch } from "./launch-record.ts";
import { legacyCheck } from "./check.ts";
import { checkFacts } from "./check-status.ts";
import { impactsOn } from "./impact.ts";
import { renderCheckBlock } from "./check-view.ts";

import { bindRun, history, runOfPath } from "./herdr-runs.ts";

/** How a todo whose anchor is verdict-only gets a witnessed command instead. */
const COMMAND_INSTEAD =
	"To have a command witnessed instead, set check: { commands: [\"npm test\"] }, one command per entry (`npm test` and `npm run check`, not `npm test && npm run check`); after that its commands are locked, with one re-anchor allowed before their first witnessed run";

const uid = /^t_[a-z2-7]{10}$/;
const local = /^([a-f0-9]{8})#([1-9]\d*)$/i;
const record = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const nonblank = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0;

interface LaunchTarget { item: string; id: number; uid?: string; generation: symbol }

/** Per-load observer. A returned name is data, not a shell argument or a pane lookup. */
export function registerHerdrOwner(pi: ExtensionAPI, finish: FinishCall) {
	// A numeric id can be reused by clear or a branch switch before Herdr acknowledges the launch.
	// Pin the list generation for a legacy task; ordinary updates replace task objects but retain this identity.
	const pending = new Map<string, Map<string, LaunchTarget>>();
	pi.on("tool_call", (event, ctx) => {
		if (event.toolName !== "subagent" || typeof event.input.item !== "string") return;
		const item = event.input.item;
		const match = local.exec(item);
		if (!match) return;
		const session = sid(ctx);
		if (session.slice(0, 8).toLowerCase() !== match[1].toLowerCase()) return;
		const task = getState(session).tasks.find(t => t.id === Number(match[2]) && t.status !== "deleted");
		const generation = listGeneration(session);
		if (!task || !generation) return;
		const calls = pending.get(session) ?? new Map<string, LaunchTarget>();
		calls.set(event.toolCallId, { item, id: task.id, uid: task.uid, generation });
		pending.set(session, calls);
	});
	// A blocked call need not produce a result. Drop any leftover captures at the turn boundary.
	pi.on("agent_end", (_event, ctx) => { pending.delete(sid(ctx)); });
	pi.on("tool_result", async (event, ctx) => {
		const resume = event.toolName === "subagent_resume";
		if (!resume && event.toolName !== "subagent") return;
		const session = sid(ctx);
		const calls = pending.get(session);
		const capture = calls?.get(event.toolCallId);
		calls?.delete(event.toolCallId);
		if (!calls?.size) pending.delete(session);
		const d = event.details;
		if (event.isError || !record(d) || d.status !== "started" || !nonblank(d.name) || !nonblank(d.id)) return;
		const item = d.item;
		const path = resume ? event.input.sessionPath : d.sessionFile;
		if (resume ? (!nonblank(path) || path !== d.sessionPath) : (typeof item !== "string" || item !== event.input.item)) return;
		const pinned = capture?.item === item ? capture : undefined;
		if (!resume && !pinned && !(typeof item === 'string' && uid.test(item))) return;
		const pane = record(d.worktree) ? d.worktree.paneId : undefined;
		const agent = d.agent ?? event.input.agent;
		const run = { name: d.name, id: d.id, ...(nonblank(path) ? {session:path} : {}), ...(nonblank(agent) ? {agent} : {}), ...(nonblank(pane) ? { pane } : {}) };
		const warn = (why: string | undefined, more: string[] = []) => ({
			content: [
				...event.content,
				...(why === undefined ? [] : [{ type: "text" as const, text: `Todo owner binding: ${sanitizeTerminalText(why)}` }]),
				...more.map((text) => ({ type: "text" as const, text })),
			],
			structuredContent: event.structuredContent,
		});
		if (runningGuard(session)) return warn("cannot update the list from its own change guard");
		// A launch into a linked worktree binds the todo to that worktree's branch (head-evidence.ts); a resume keeps the binding it has.
		const dir = resume ? undefined : record(d.worktree) && nonblank(d.worktree.path) ? d.worktree.path : nonblank(event.input.cwd) ? resolve(ctx.cwd, event.input.cwd) : undefined;
		let boundBranch: Awaited<ReturnType<typeof launchBranch>>;
		let notice: string | undefined;
		try {
			boundBranch = dir ? await launchBranch(dir, ctx.cwd) : undefined;
		} catch (error) {
			if (!(error instanceof GitReadError)) throw error;
			notice = `${error.message}; the todo is not bound to a branch`;
		}
		try {
			return await withSessionLock(session, async () => {
				const before = getState(session);
				if (pinned && !pinned.uid && listGeneration(session) !== pinned.generation) return;
				const matches = resume ? before.tasks.filter(t => t.status !== 'deleted' && history(t.metadata?.herdr).runs.some(r => runOfPath(r, path as string))) : [];
				if (resume && matches.length !== 1) return;
				const task = resume ? matches[0] : pinned && !pinned.uid
					? before.tasks.find(t => t.id === pinned.id && !t.uid)
					: before.tasks.find(t => t.uid === (pinned?.uid ?? item));
				if (!task || task.status === "deleted") return;
				const herdr = bindRun(task.metadata?.herdr, run);
				// A launch onto the bound branch keeps the binding as it was. One onto another branch rebinds, with a new start, only when the
				// todo has no binding or its branch was deleted or merged (rebindRefusal); else the binding stays and the launch is told so.
				const current = boundBranchOf(task);
				let rebind = false;
				try {
					const same = !!boundBranch && !!current && current.ref === boundBranch.ref && (await commonDirOf(current.repo)) === (await commonDirOf(boundBranch.repo));
					if (boundBranch && !same) {
						const refusal = await rebindRefusal(task, witnessesOn(ctx));
						rebind = !refusal;
						if (refusal && current) notice = `the todo stays bound to branch ${current.ref} in ${current.repo}, not ${boundBranch.ref}; ${refusal}`;
					}
				} catch (error) {
					if (!(error instanceof GitReadError)) throw error;
					notice = `${error.message}; the todo keeps its binding`;
				}
				let base: string | undefined;
				if (boundBranch && rebind) {
					try {
						base = await configuredBase(boundBranch.repo, boundBranch.ref);
					} catch (error) {
						if (!(error instanceof GitReadError)) throw error;
						notice = `${error.message}; the branch binding has no recorded base and will recheck the repository setting`;
					}
				}
				const params = { action: "update", id: task.id, owner: herdr.name, metadata: { herdr, ...(rebind ? { [BOUND_BRANCH]: { ...boundBranch, ...(base ? { base } : {}) } } : {}) } };
				const result = await finish(ctx, "update", params, before, applyTaskMutation(before, "update", params), undefined, undefined, undefined, "launch");
				if (result.details.error) return warn(notice ? `${notice}; ${result.details.error}` : result.details.error);
				// The child's session file, as this hook saw the launch acknowledge it: the only files whose witnessed runs count for the todo.
				recordLaunch(pi, session, task.uid, d.id as string, nonblank(path) ? path : undefined, rebind ? boundBranch : undefined);
				// Say now, while the todo can still gain a command, how a bound todo without one completes: a prose anchor reads as a
				// verdict-only check (Boss decision 3), legal on a bound todo; with no check at all it completes only while its branch gains no commits.
				const after = getState(session).tasks.find((t) => t.id === task.id);
				const binding = boundBranchOf(after);
				if (binding && !after?.check && !anchorParts(after?.anchor)) {
					const verdicts = legacyCheck(after?.anchor)?.verdicts ?? [];
					const unnamed = verdicts.length
						? `the todo is bound to branch ${binding.ref} and its anchor names no command, so it reads as a verdict-only check: it completes once its verdict ${verdicts.map((v) => `${v.kind} (${v.text})`).join(", ")} is recorded as passing (update { id: ${after!.id}, verdict: { index: 0, who, result: "pass", head } }), and no run is asked of it. ${COMMAND_INSTEAD}`
						: `the todo is bound to branch ${binding.ref} and has no check: it completes without one only while branch ${binding.ref} gains no commits since the launch. ${ANCHOR_MUST_NAME_A_COMMAND}. After that its commands are locked, with one re-anchor allowed before their first witnessed run`;
					notice = notice ? `${notice}; ${unnamed}` : unnamed;
				}
				// The launch's check: its instructions as the binding left it, or why the repository refuses its commands (check-launch.ts).
				const checked: string[] = [];
				if (after) {
					const at = binding?.worktree ?? dir ?? ctx.cwd;
					const verdict = launchVerdict(after, at);
					if (!verdict.ok) {
						checked.push(...verdict.refusals.map((refusal) => `Todo check: ${refusal}`));
						checked.push(`Todo check: set the command the repository runs on #${after.id}; while it is locked, with check.reanchor: { why }, before its first witnessed run.`);
					} else if (verdict.phase !== "none") {
						const facts = await checkFacts(after, witnessesOn(ctx), failuresOn(ctx), impactsOn(ctx), true);
						const block = facts && renderCheckBlock(after, facts, at);
						if (block) checked.push(block);
					}
				}
				if (notice || checked.length) return warn(notice, checked);
			});
		} catch (error) {
			// Herdr already launched the child. Don't turn a persistence error into a failed launch/retry.
			return warn(error instanceof Error ? error.message : String(error));
		}
	});
}

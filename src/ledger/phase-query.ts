/**
 * The `todo:phase` query (CONTRACT.md, Event `todo:phase`): a reply slot through which a close guard asks the ledger, per todo, its check
 * phase, what the check still lacks, and whether `update { status: "completed" }` would be accepted now. The answer comes from the
 * completion gate itself (finish-call.ts `ledgerVerdict`, on the runs a completion counts, nested-view.ts `completionProof`), so a guard
 * never re-derives it from the snapshot. Change guards (`todo:guard`) are not asked: a guard that asks would wait on itself.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { applyTaskMutation, changesState } from "../state/state-reducer.ts";
import type { TaskState } from "../state/state.ts";
import { getState } from "../state/store.ts";
import { sanitizeTerminalText } from "../tool/sanitize.ts";
import type { Task, TaskMutationParams } from "../tool/types.ts";
import { checkOf, requirementOf, verdictsPassed } from "./check.ts";
import { type CheckFacts, checkFacts, type Phase, runnerShows } from "./check-status.ts";
import { ledgerVerdict } from "./finish-call.ts";
import { cachedGitReads, commitOf, mapLimited } from "./git-branch.ts";
import { boundBranchOf } from "./head-evidence.ts";
import type { NamespaceRegistry } from "./namespaces.ts";
import { completionProof } from "./nested-view.ts";
import { phaseSession } from "./phase-event.ts";
import { normalize, type Witness } from "./witness.ts";

export const PHASE_EVENT = "todo:phase";

/** One todo in the reply to `todo:phase`. */
export interface PhaseReport {
	phase: Phase;
	/** Bound to a branch (`metadata.boundBranch`). */
	bound: boolean;
	/** The bound branch's head, when it could be read. */
	head?: string;
	/** Whether `update { id, status: "completed" }` would be accepted now by the ledger's own rules. */
	completable: boolean;
	/** What the check lacks to be shown. A todo may be completable without it: unbound, merged, or with nothing to show. */
	missing: {
		/** Commands, as stored, without a witnessed green run on the bound head. */
		commands: string[];
		/** `new` commands, as stored, without their witnessed failing run. */
		red: string[];
		/** Verdicts not recorded as passing: index into the check's verdicts. */
		verdicts: Array<{ index: number; kind: string; text: string }>;
		/** The runner whose passed outcome on the head is still missing. */
		runner?: string;
	};
	/** The completion gate's refusal, when not completable. */
	reason?: string;
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** The session's manager, or an empty branch when the ledger has not seen it: then no run counts, as none would. */
function sessionOf(session: string) {
	return { sessionManager: phaseSession(session) ?? { getSessionId: () => session, getBranch: () => [] as unknown[] } };
}

/** Why `update { status: "completed" }` of `task` would be refused now, or `undefined` when it would be accepted. */
async function completionRefusal(namespaces: NamespaceRegistry, session: string, before: TaskState, task: Task, runs: readonly Witness[], fails: readonly Witness[]): Promise<string | undefined> {
	const input = { action: "update", id: task.id, status: "completed" } as TaskMutationParams;
	const result = applyTaskMutation(before, "update", input);
	if (result.op.kind === "error") return result.op.message;
	if (!changesState(result.op)) return undefined;
	// A status-only update sets no check, so the directory the check-set rule reads is never used.
	const verdict = await ledgerVerdict(namespaces, session, process.cwd(), input, before, result, "tool", () => runs, () => fails);
	return verdict.refusal;
}

/**
 * The stored form of each command of `task` (check.commands entries, or the legacy anchor's code spans) by the normalized form the
 * gate compares, so a caller can quote it verbatim.
 */
function storedCommands(task: Task): Map<string, string> {
	const stored = task.check ? task.check.commands ?? [] : [...(task.anchor ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1]);
	const byNorm = new Map<string, string>();
	for (const command of stored) if (!byNorm.has(normalize(command))) byNorm.set(normalize(command), command);
	return byNorm;
}

function missingOf(task: Task, facts: CheckFacts | undefined): PhaseReport["missing"] {
	const missing: PhaseReport["missing"] = { commands: [], red: [], verdicts: [] };
	const req = requirementOf(task);
	const read = checkOf(task);
	if (!req || !read || !facts) return missing;
	const stored = storedCommands(task);
	const literal = (command: string) => stored.get(command) ?? command;
	missing.commands = req.commands.filter((_, i) => !facts.green[i]).map(literal);
	missing.red = req.fresh.filter((i) => !facts.red[i]).map((i) => literal(req.commands[i]));
	const records = verdictsPassed(req.verdicts, read.check.recorded);
	missing.verdicts = req.verdicts.flatMap((v, index) => (records[index]?.result === "pass" ? [] : [{ index, kind: v.kind, text: v.text }]));
	if (req.runner && !runnerShows(facts.runner, !!facts.binding, facts.head)) missing.runner = req.runner.name;
	return missing;
}

async function reportOf(namespaces: NamespaceRegistry, session: string, before: TaskState, task: Task): Promise<PhaseReport> {
	const binding = boundBranchOf(task);
	try {
		const proof = completionProof(sessionOf(session), task);
		const runs = proof.runs(), fails = proof.fails();
		const facts = await checkFacts(task, runs, fails);
		let head = facts?.head;
		if (binding && !facts) head = await commitOf(binding.repo, `refs/heads/${binding.ref}`).catch(() => undefined);
		const reason = await completionRefusal(namespaces, session, before, task, runs, fails);
		return {
			phase: facts?.phase ?? "none",
			bound: !!binding,
			...(head ? { head } : {}),
			completable: reason === undefined,
			missing: missingOf(task, facts),
			...(reason === undefined ? {} : { reason }),
		};
	} catch (error) {
		const why = error instanceof Error ? error.message : String(error);
		return {
			phase: "none", bound: !!binding, completable: false, missing: { commands: [], red: [], verdicts: [] },
			reason: sanitizeTerminalText(`#${task.id} "${task.subject}": the ledger could not judge its completion: ${why}`),
		};
	}
}

async function answer(namespaces: NamespaceRegistry, session: string, items: readonly string[], fresh: boolean): Promise<{ items: Record<string, PhaseReport> }> {
	// The list as it stands when asked; no session lock, since a change guard that asks runs inside a call that holds it.
	const before = getState(session);
	const wanted = new Set(items);
	const found = before.tasks.filter((t): t is Task & { uid: string } => typeof t.uid === "string" && wanted.has(t.uid));
	const reports = await cachedGitReads(fresh, () => mapLimited(found, (task) => reportOf(namespaces, session, before, task)));
	return { items: Object.fromEntries(found.map((t, i) => [t.uid, reports[i]])) };
}

/**
 * `todo:phase` (a reply slot): `{ v: 1, session, items, fresh?, out? }`. The handler sets `out` synchronously to a promise of
 * `{ items: Record<uid, PhaseReport> }` for the todos of `session` whose uid `items` names; the promise never rejects. Git reads are
 * cached for 60 seconds; `fresh: true` reads again. Another version, a malformed request, or an `out` already set gets nothing.
 */
export function registerPhaseQuery(pi: ExtensionAPI, namespaces: NamespaceRegistry): void {
	pi.events.on(PHASE_EVENT, (request) => {
		if (!isRecord(request) || request.v !== 1 || request.out !== undefined) return;
		const { session, items } = request;
		if (typeof session !== "string" || !Array.isArray(items) || !items.every((i) => typeof i === "string")) return;
		request.out = answer(namespaces, session, items as string[], request.fresh === true).catch(() => ({ items: {} }));
	});
}

/**
 * A bound todo can complete when this session witnessed every anchor check on the current head; the caller need not copy the runs
 * into evidence. A merged branch with an untested or deleted head needs evidence pointing to witnessed work of its own in the base.
 * The ledger checks metadata.boundBranch before the change guards; the git reads live in git-branch.ts.
 */

import { isAbsolute } from "node:path";
import type { Op } from "../state/state-reducer.ts";
import type { TaskState } from "../state/state.ts";
import { sanitizeTerminalText } from "../tool/sanitize.ts";
import type { Task, TaskMutationParams, VerdictRecord } from "../tool/types.ts";
import { commandsOf, type Requirement, requirementOf, runnerOutcome, verdictsPassed } from "./check.ts";
import { neverRan, neverRanOf, redsSeen, runnerShows } from "./check-status.ts";
import { type ImpactFact, scopedProof } from "./impact.ts";
import { carried, reason as reuseReason, type Reused } from "./reuse.ts";
import { declaresVoid, voidConflict } from "./void-completion.ts";
import type { NamespaceValidator } from "./contract.ts";
import { baseOf, commitOf, contains, GitReadError, unreadableRepo } from "./git-branch.ts";
import { anchorParts, checkRun, coverage, matchedParts, ROTATED, type Witness } from "./witness.ts";

export const BOUND_BRANCH = "boundBranch";

export interface BoundBranch {
	/** A path in the repository: its git directory (what a launch records) or any checkout of it. May move to another clone while the todo is open, once it cannot be read. */
	repo: string;
	/** The branch name, as `git branch` shows it. */
	ref: string;
	/** The branch it merges into. Without one, use the repository setting, then the usual defaults. */
	base?: string;
	/** The worktree the launch ran in, for readers; the check does not need it. */
	worktree?: string;
	/** The branch's head when a launch bound it: commits after it are the branch's own work. A binding made by hand has none. */
	start?: string;
}

const FIELDS = ["repo", "ref", "base", "worktree", "start"];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A branch or revision name git takes as one argument: no leading `-`, no whitespace, none of git's revision syntax. */
const revName = (value: unknown): value is string =>
	typeof value === "string" && /^[^-\s~^:?*[\\][^\s~^:?*[\\]*$/.test(value) && !value.includes("..") && !value.includes("@{");

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whether `base` spells branch `ref` itself or one of its remote-tracking refs. */
const ownRef = (base: string, ref: string) =>
	base === ref || base === `refs/heads/${ref}` || new RegExp(`^(refs/)?remotes/[^/]+/${escape(ref)}$`).test(base);

const absolute = (value: unknown): value is string => typeof value === "string" && value.trim() === value && value.length > 0 && isAbsolute(value);

/** Why `value` is no `metadata.boundBranch`, or `undefined` when it is one. */
export function boundBranchError(value: unknown): string | undefined {
	if (!isRecord(value)) return "must be an object { repo, ref, base?, worktree?, start? }";
	const extra = Object.keys(value).filter((k) => !FIELDS.includes(k));
	if (extra.length) return `unknown field ${extra.map((k) => `"${k}"`).join(", ")} (known: ${FIELDS.join(", ")})`;
	if (!absolute(value.repo)) return "repo must be an absolute path in the repository";
	if (!revName(value.ref)) return "ref must be a branch name";
	if (value.base !== undefined && !revName(value.base)) return "base must be a branch name when present";
	if (value.base !== undefined && ownRef(value.base as string, value.ref)) return "base must not be the branch itself or its remote-tracking ref";
	if (value.worktree !== undefined && !absolute(value.worktree)) return "worktree must be an absolute path when present";
	if (value.start !== undefined && !(typeof value.start === "string" && /^[0-9a-f]{40,64}$/.test(value.start))) return "start must be a full commit sha when present";
	return undefined;
}

/** Accepts a valid binding and the removal of the key; whether an open todo may lose its binding is judged with the list (below). */
export const validateBoundBranch: NamespaceValidator = (value) => (value === undefined ? undefined : boundBranchError(value));

export function boundBranchOf(task: Task | undefined): BoundBranch | undefined {
	const value = task?.metadata?.[BOUND_BRANCH];
	return boundBranchError(value) === undefined ? (value as BoundBranch) : undefined;
}

/** Evidence shas that can name a commit: seven to 64 hex digits, compared in lower case. */
const SHA = /^[0-9a-f]{7,64}$/;

function passingShas(task: Task): string[] {
	const shas = (task.evidence ?? []).filter((e) => e.result === "pass" && typeof e.sha === "string").map((e) => e.sha!.trim().toLowerCase());
	return [...new Set(shas.filter((sha) => SHA.test(sha)))];
}

/** `text` as one POSIX shell word. */
const shellQuote = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;

const MAX_LISTED = 5;
const listed = (shas: string[]) => shas.slice(0, MAX_LISTED).join(", ") + (shas.length > MAX_LISTED ? ` and ${shas.length - MAX_LISTED} more` : "");

/**
 * Finds a tested commit of the branch's own work: a witnessed commit (`shas`) that `repo` resolves, that `base` holds, and
 * that descends from the binding's `start` without being it. The start must resolve in `repo`, and, when the branch still exists, be an
 * ancestor of its `head`. This is the only way a merged branch completes without evidence on its head; a binding without a start has
 * none. Evidence shas `repo` does not know are skipped.
 */
async function ownWorkInBase(binding: BoundBranch, shas: string[], base: string, head?: string): Promise<string | undefined> {
	const start = binding.start ? await commitOf(binding.repo, binding.start) : undefined;
	if (!start || (head && !(await contains(binding.repo, start, head)))) return undefined;
	for (const sha of shas) {
		const commit = await commitOf(binding.repo, sha);
		if (!commit || commit === start) continue;
		if ((await contains(binding.repo, start, commit)) && (await contains(binding.repo, commit, base))) return commit;
	}
	return undefined;
}

/**
 * Why a launch onto another branch cannot replace `task`'s binding. It may if the todo has none, its branch no longer exists, or the branch merged
 * with a tested commit of its own work, one of the launching session's witnessed `runs`. Otherwise the binding stays, so a reviewer's
 * worktree never takes over a worker's todo. A git read that gives no answer throws a `GitReadError`.
 */
export async function rebindRefusal(task: Task, runs: readonly Witness[]): Promise<string | undefined> {
	const binding = boundBranchOf(task);
	if (!binding) return undefined;
	const unreadable = await unreadableRepo(binding.repo);
	if (unreadable) return unreadable;
	const head = await commitOf(binding.repo, `refs/heads/${binding.ref}`);
	if (!head) return undefined;
	const base = await baseOf(binding, "allow");
	if (base.sha && await contains(binding.repo, head, base.sha) && await ownWorkInBase(binding, coverage(task.evidence ?? [], commandsOf(task), runs).tested, base.sha, head)) return undefined;
	return `a launch rebinds it only once that branch is deleted, or merged into ${base.name} with a commit of its own work whose anchor run was witnessed in this session (the launching one)`;
}

/** What a launch that binds a todo without a command to witness tells the launcher. */
export const ANCHOR_MUST_NAME_A_COMMAND =
	"once its branch gains commits, a bound todo completes only on its check: a command witnessed green on the head, or, for a verdict-only check, its verdicts recorded as passing. Name the command with check: { commands: [\"npm test\"] } (or in the anchor's backticks), one command per code span or entry (`npm test` and `npm run check`, not `npm test && npm run check`, and not one word such as `main`)";

/**
 * What a refused completion still lacks, as the rule that refused it checked: commands (whitespace normalized, as the check compares
 * them) without a witnessed green run on the head, `new` commands without their failing run, verdicts not recorded as passing (`index`
 * into the check's verdicts), and the runner whose passed outcome on the head is missing. A refusal for another reason (no check, a
 * repository that cannot be read, the void rule) lacks none of these.
 */
export interface CompletionGaps {
	commands: string[];
	red: string[];
	verdicts: Array<{ index: number; kind: string; text: string }>;
	runner?: string;
}

/** What a judged completion reads: this session's witnessed passing and failing runs, and the task's verdict records. */
interface Proof {
	runs: readonly Witness[];
	fails: readonly Witness[];
	impacts: readonly ImpactFact[];
	records: readonly VerdictRecord[] | undefined;
	/** The completing session: a run another session witnessed is a child's, launched on the todo (Boss decision 7). */
	self?: string;
	/** Told what a refusal lacks, just before the refusal is returned. */
	gaps?: (gaps: CompletionGaps) => void;
}

/** Report `g` to whoever asked for the gaps of this refusal; unrecorded verdicts `open` lack unless `g` says otherwise. */
type Gap = (g?: Partial<CompletionGaps>) => void;

const verdictName = (v: { kind: string; text: string }) => `${v.kind} (${v.text})`;
const RECORD_HOW = `Record each with update (verdict: { index, who, result: "pass", head }) once it is given.`;

/**
 * Why bound `task` may not complete, or `undefined` when it may; a git read that gave no answer refuses. A task with a check completes
 * once its commands are witnessed green on the head, each `new` command was seen failing first, and its verdicts are recorded as
 * passing; or by the merged-branch rules. A verdict-only check needs no run. A task with no check completes only while its branch has
 * no commits of its own since the launch's start.
 */
async function judge(task: Task, binding: BoundBranch, proof: Proof, report: (note: string) => void): Promise<string | undefined> {
	const req = requirementOf(task);
	try {
		if (!req) return await judgeUnchecked(task, binding, report);
		const records = verdictsPassed(req.verdicts, proof.records);
		const unrecorded = req.verdicts.filter((_, i) => records[i]?.result !== "pass");
		const open = req.verdicts.flatMap((v, index) => (records[index]?.result === "pass" ? [] : [{ index, kind: v.kind, text: v.text }]));
		const gap: Gap = (g = {}) => proof.gaps?.({ commands: [], red: [], verdicts: open, ...g });
		if (req.runner) return await judgeRunner(task, req, unrecorded, binding, report, gap);
		if (!req.commands.length) {
			const legacy = req.legacy ? ` Its anchor names no command to witness; to have one witnessed, set check: { commands: ["npm test"] }, one command per code span or entry (\`npm test\` and \`npm run check\`, not \`npm test && npm run check\`).` : "";
			if (unrecorded.length) {
				gap();
				return `#${task.id} "${task.subject}" cannot complete: its check's verdicts ${unrecorded.map(verdictName).join(", ")} are not recorded as passing. ${RECORD_HOW}${legacy}`;
			}
			report(sanitizeTerminalText(`#${task.id} completed on recorded verdicts: ${req.verdicts.map((v, i) => `${verdictName(v)} by ${records[i]!.who}${records[i]!.head ? ` @ ${records[i]!.head!.slice(0, 12)}` : ""}`).join("; ")}.`));
			return undefined;
		}
		return await judgeRead(task, req, unrecorded, binding, proof, report, gap);
	} catch (error) {
		if (!(error instanceof GitReadError)) throw error;
		return `#${task.id} "${task.subject}" cannot complete: ${error.message} for its bound branch ${binding.ref}. Nothing changed; try again.`;
	}
}

/** A bound task with no check: it completes only while its branch has no commits of its own since a launch's `start`. */
async function judgeUnchecked(task: Task, binding: BoundBranch, report: (note: string) => void): Promise<string | undefined> {
	const who = `#${task.id} "${task.subject}"`;
	const branch = `branch ${binding.ref} in ${binding.repo}`;
	const setOne = `Set a check (check: { commands: ["npm test"] }, or verdicts) and show it on the head in this session.`;
	if (!binding.start) return `${who} is bound to ${branch} and has no check. A bound todo completes without one only while its branch has no commits since a launch's start, and a binding made by hand records none. ${setOne}`;
	const unreadable = await unreadableRepo(binding.repo);
	if (unreadable) return `${who} cannot complete: its bound ${branch} cannot be read: ${unreadable}.`;
	const head = await commitOf(binding.repo, `refs/heads/${binding.ref}`);
	const start = await commitOf(binding.repo, binding.start);
	if (head && start && (head === start || (await contains(binding.repo, head, start)))) {
		report(sanitizeTerminalText(`#${task.id} completed without a check: branch ${binding.ref} has no commits since its start ${binding.start.slice(0, 12)}.`));
		return undefined;
	}
	const why = !head ? "no longer exists" : !start ? `has a start ${binding.start} the repository does not know` : `gained commits since its start ${binding.start}`;
	return `${who} has no check, and its bound ${branch} ${why}: a bound todo whose branch has commits of its own completes only on a check. ${setOne}`;
}

/**
 * A bound runner check (`runner`, `result`): it completes when its runner's outcome passed on the branch's head (or names no head), and
 * its verdicts are recorded; or by the merged-branch rules, with the commit the outcome names as the tested commit of the branch's own
 * work. A void outcome completes by the void rule before this.
 */
async function judgeRunner(task: Task, req: Requirement, unrecorded: Requirement["verdicts"], binding: BoundBranch, report: (note: string) => void, gap: Gap): Promise<string | undefined> {
	const runner = req.runner!;
	const who = `#${task.id} "${task.subject}"`;
	const branch = `branch ${binding.ref} in ${binding.repo}`;
	const by = `run by ${runner.name}`;
	const unreadable = await unreadableRepo(binding.repo);
	if (unreadable) return `${who} cannot complete: its bound ${branch} cannot be read: ${unreadable}.`;
	const outcome = runnerOutcome(task);
	if (outcome?.outcome !== "passed") {
		gap({ runner: runner.name });
		return `${who} is bound to ${branch}, and its check is ${by}: ${runner.result} has no passed outcome (${outcome ? outcome.outcome : "none yet"}). ${runner.name} writes it when its run passes; a void outcome completes with the void rule.`;
	}
	const head = await commitOf(binding.repo, `refs/heads/${binding.ref}`);
	const passedOn = outcome.head ? await commitOf(binding.repo, outcome.head) : head;
	const accept = (sha: string) => {
		if (unrecorded.length) {
			gap();
			return `${who}'s check, ${by}, passed on ${sha.slice(0, 12)}, but its verdicts ${unrecorded.map(verdictName).join(", ")} are not recorded as passing. ${RECORD_HOW}`;
		}
		report(sanitizeTerminalText(`#${task.id} completed on ${runner.name}'s passed outcome on ${sha.slice(0, 12)} (${runner.result}).`));
		return undefined;
	};
	if (head && runnerShows(outcome, true, head)) return accept(head);
	const base = await baseOf(binding);
	if (passedOn && base.sha && (!head || await contains(binding.repo, head, base.sha))) {
		const merged = await ownWorkInBase(binding, [passedOn], base.sha, head);
		if (merged) return accept(merged);
	}
	const on = outcome.head ? `passed on ${outcome.head.slice(0, 12)}` : "passed";
	const where = head ? `not on the head ${head}` : "and the branch no longer exists";
	gap({ runner: runner.name });
	return `${who} is bound to ${branch}: its check, ${by}, ${on}, ${where}, and ${base.name} holds no commit of the branch's own work that it passed on. Have ${runner.name} run it on the head.`;
}

async function judgeRead(task: Task, req: Requirement, unrecorded: Requirement["verdicts"], binding: BoundBranch, proof: Proof, report: (note: string) => void, gap: Gap): Promise<string | undefined> {
	const { runs } = proof;
	const who = `#${task.id} "${task.subject}"`;
	const branch = `branch ${binding.ref} in ${binding.repo}`;
	const unreadable = await unreadableRepo(binding.repo);
	if (unreadable) {
		return `${who} cannot complete: its bound ${branch} cannot be read: ${unreadable}. Restore the repository, or point metadata.boundBranch.repo at a clone that holds ${binding.ref}.`;
	}
	const base = await baseOf(binding);
	const claimed = passingShas(task);
	const head = await commitOf(binding.repo, `refs/heads/${binding.ref}`);
	const cov = coverage(task.evidence ?? [], req.commands, runs, (h) => h.sha === head && h.ref === binding.ref && h.repo === binding.repo);
	const shas = cov.tested;
	const accept = (sha: string, reused: Array<Reused | undefined> = []) => {
		const used = cov.used(sha);
		const child = (session: string) => proof.self !== undefined && session !== proof.self;
		const checks = used.map((r) => `"${r.command}" on ${sha.slice(0, 12)}${r.checkout ? ` in ${r.checkout}` : ""}${child(r.session) ? ` by ${r.source ? "source" : "child"} session ${r.session.slice(0, 8)}` : ""}`);
		const who = used.some(r => r.source) ? "witnessed runs verified through rotation" : used.some((r) => child(r.session)) ? "witnessed runs of this session and the children it launched on it" : "runs this session witnessed";
		const actor = (session: string) => !child(session) ? "" : runs.some(r => r.session === session && r[ROTATED]?.source) ? "source " : "child ";
		const kept = reused.flatMap((r, i) => r ? [`"${req.commands[i]}" from ${r.from.slice(0, 12)} (run ${r.source.toolCallId} in ${actor(r.source.session)}session ${r.source.session.slice(0, 8)}; ${reuseReason(r)})`] : []);
		const direct = checks.length ? `${who}: ${checks.slice(0, MAX_LISTED).join("; ")}${checks.length > MAX_LISTED ? ` and ${checks.length - MAX_LISTED} more` : ""}` : sha.slice(0, 12);
		report(sanitizeTerminalText(`#${task.id} completed on ${direct}${kept.length ? `; reused: ${kept.join("; ")}` : ""}.`));
		return undefined;
	};
	const missingBase = `the repository has no base ${base.name} to show it merged`;
	if (head) {
		// A carry only closes a gap on this head. Never add it to cov.tested, which also serves both merge rules.
		const reuse = carried(task.uid, binding, head, req.commands, runs, proof.fails, proof.impacts);
		const kept = req.commands.map((_, i) => cov.source(head, i) ? undefined : reuse[i]);
		const left = req.commands.filter((_, i) => !cov.source(head, i) && !kept[i]);
		if (!left.length) {
			// Green on the head shows the check once each new command was seen failing first and every verdict is recorded.
			const gaps: string[] = [];
			const red = req.fresh.length ? await redsSeen(req, binding, head, proof.fails) : [];
			const lacking = req.fresh.filter((i) => !red[i]).map((i) => req.commands[i]);
			const unrun = await neverRanOf(lacking, binding, head, proof.fails);
			const many = lacking.length > 1;
			if (lacking.length) gaps.push(`its new command${many ? "s" : ""} ${lacking.map((c) => `"${c}"`).join(" and ")} ${many ? "have" : "has"} no witnessed failing run on a commit of the branch's own work up to the head: run ${many ? "each" : "it"} alone, failing, on the commit that adds its test, before the fix.${unrun ? ` Its run of "${unrun.command}" with exit ${unrun.exit} does not count: the shell could not run the command.` : ""} If the fix is in already, commit your other work first; if a step fails, git revert --abort and stop: git revert <fix>, run the command (red), revert that commit, run it again (green). If one commit holds the test and the fix: git revert -n <fix>, git checkout HEAD -- <test files>, commit, and go on the same way. Of several fix commits revert each, newest first, then revert those reverts, newest first; a merge needs git revert -m 1`);
			if (unrecorded.length) gaps.push(`its verdicts ${unrecorded.map(verdictName).join(", ")} are not recorded as passing. ${RECORD_HOW}`);
			const but = gaps.join("; and ");
			if (gaps.length) {
				gap({ red: lacking });
				return `${who} is bound to ${branch}, whose head ${head} was witnessed green, but ${but}${but.endsWith(".") ? "" : "."}`;
			}
			return accept(head, kept);
		}
		// Merged: the base holds the head and a tested commit of the branch's own work. A hand-made binding has no start.
		const baseSha = base.sha;
		const inBase = !!binding.start && !!baseSha && await contains(binding.repo, head, baseSha);
		const mergedWork = inBase && await ownWorkInBase(binding, shas, baseSha, head);
		if (mergedWork) return accept(mergedWork);
		const onHead = cov.misses.find((m) => head.startsWith(m.sha));
		const seen = cov.parts && left.length < cov.parts.length
			? `Its witnessed runs on that commit still lack the anchor's command ${left.map((p) => `"${p}"`).join(" and ")}; each command of the anchor must pass.`
			: onHead
			? `Its passing evidence on that commit is no run this session witnessed: ${onHead.why}.`
			: claimed.length ? `Its passing evidence names other commits: ${listed(claimed)}.` : "It has no passing evidence on that commit.";
		const merged = !base.sha ? ` Without a tested head, ${missingBase}.` : !binding.start ? ` A hand-made binding cannot use a merge into ${base.name}.` : inBase ? ` ${base.name} holds the head, but no tested commit of the branch's own work that this session witnessed.` : ` The branch is not merged into ${base.name}.`;
		const anchor = task.anchor ? `the anchor (${task.anchor})` : "the anchor";
		if (proof.gaps) {
			// Each of these blocks too once the head is green; a red read that gives no answer leaves every `new` command lacking.
			const red = req.fresh.length ? await redsSeen(req, binding, head, proof.fails).catch(() => req.commands.map(() => false)) : [];
			gap({ commands: left, red: req.fresh.filter((i) => !red[i]).map((i) => req.commands[i]) });
		}
		return `${who} is bound to ${branch}, whose head is ${head}. ${seen}${merged} Run ${anchor} yourself in this session on the head ${head}; relayed results do not count. Run it on a clean checkout of the head; no matching hand-written evidence is needed. A failed or piped check does not count; a check longer than a bash call may take goes under MonitorCreate in this session, whose exit-0 finish counts the same.`;
	}
	// Deleted after a merge: a tested commit of the branch's own work (not the start or before it) is in the base.
	const mergedWork = base.sha && await ownWorkInBase(binding, shas, base.sha);
	if (mergedWork) return accept(mergedWork);
	let why: string;
	if (!base.sha) why = missingBase;
	else if (!binding.start) why = `a binding made by hand has no start to tell the branch's own commits from those in ${base.name}`;
	else if (!(await commitOf(binding.repo, binding.start))) why = `its start ${binding.start} is not in ${binding.repo}, so no commit in ${base.name} can show the branch's own work`;
	else if (shas.length) why = `none of the commits its witnessed runs tested (${listed(shas)}) is a commit of its own work in ${base.name}`;
	else if (claimed.length) why = `none of its passing evidence (${listed(claimed)}) shows a witnessed run on its work in ${base.name}: ${cov.misses[0]?.why ?? "no witnessed run covers every command of the anchor"}`;
	else why = `it has no passing evidence to show its work is in ${base.name}`;
	// A squash or rebase merge leaves the branch's own commits out of the base: restoring the branch at its last head lets the head
	// rule judge it.
	const lastTested = shas.at(-1);
	const command = `\`git -C ${shellQuote(binding.repo)} branch ${binding.ref} <last head>\``;
	gap({ commands: req.commands });
	const restore = `restore it at its last head (the merged commit) with ${command}, and run the anchor yourself in this session on that commit${lastTested ? `, if it is not ${lastTested}` : ""}`;
	return `${who} cannot complete: its bound ${branch} no longer exists, and ${why}. If it was merged by squash or rebase, or deleted by mistake, ${restore}.`;
}

/**
 * Tell the caller when its update set a legacy anchor's command after binding (the one edit anchorChange allows).
 */
export function anchorChangeNote(prev: Task | undefined, next: Task | undefined): string | undefined {
	if (!prev || !next || next.check || !boundBranchOf(prev)) return undefined;
	const gained = !anchorParts(prev.anchor) && anchorParts(next.anchor);
	return gained ? sanitizeTerminalText(`#${next.id}: its anchor's command was set after binding: ${gained.map((p) => `"${p}"`).join(" and ")}. It cannot change while the todo is open, and only witnessed runs of it complete the todo.`) : undefined;
}

/** The fields of a binding that stay as they were made while its todo is open. `repo` may move to another clone once it cannot be read (repoChange); `worktree` may change. */
const FROZEN = ["ref", "base", "start"] as const;

/** Why `next` may not replace binding `prev` of an open todo through the `todo` tool, or `undefined`. */
function bindingChange(prev: unknown, next: unknown): string | undefined {
	if (prev === undefined) {
		return isRecord(next) && next.start !== undefined ? "a binding's start is recorded by a launch, never set by hand" : undefined;
	}
	if (next === undefined) return "its binding cannot be removed";
	const was = isRecord(prev) ? prev : {};
	const now = isRecord(next) ? next : {};
	const changed = FROZEN.filter((key) => was[key] !== now[key]);
	return changed.length ? `its binding's ${changed.join(", ")} cannot change` : undefined;
}

/**
 * Why an open bound todo's anchor may not change from `prev` to `next`: its command parts are what a witnessed run must have run, so they
 * stay as they were. An edit that keeps them (other text around the same code spans) passes. An anchor without a command part may gain
 * parts once, so a todo launched with a prose anchor can still name its check; after that they stay. The completing call itself is
 * judged on the anchor before it, so it cannot do that edit.
 */
function anchorChange(prev: string | undefined, next: string | undefined): string | undefined {
	if (prev === next) return undefined;
	const was = anchorParts(prev);
	if (!was) return undefined;
	const now = anchorParts(next) ?? [];
	const same = was.length === now.length && was.every((part) => now.includes(part));
	return same ? undefined : `its anchor's command ${was.map((p) => `"${p}"`).join(" and ")} cannot change`;
}

/** Why an open todo's binding may not move from `prev`'s repo to `next`'s: only away from a repository that cannot be read. */
async function repoChange(prev: unknown, next: unknown): Promise<string | undefined> {
	if (!isRecord(prev) || !isRecord(next) || prev.repo === next.repo || typeof prev.repo !== "string") return undefined;
	return (await unreadableRepo(prev.repo)) ? undefined : `its binding's repo can change only when ${prev.repo} cannot be read, and it still reads`;
}

/** Who writes a change: the `todo` tool (an agent), or the ledger recording a `subagent` launch, the only writer that may rebind. */
export type BindingWriter = "tool" | "launch";

/**
 * Why a call may not commit under the head-evidence rule, or `undefined`. A `todo` call may not set a binding's `start`, nor change
 * the binding of an open todo other than its `repo` (once it cannot be read) and `worktree` (deleting the todo stays allowed); a launch may.
 * An `update` that completes a bound todo is judged against its branch and this session's witnessed runs, read from `runs` only then.
 */
export async function headEvidenceRefusal(
	op: Op,
	before: TaskState,
	after: TaskState,
	input: TaskMutationParams,
	writer: BindingWriter = "tool",
	runs: () => readonly Witness[] = () => [],
	report: (note: string) => void = () => {},
	fails: () => readonly Witness[] = () => [],
	self?: string,
	gaps?: (gaps: CompletionGaps) => void,
	impacts: () => readonly ImpactFact[] = () => [],
): Promise<string | undefined> {
	if (op.kind === "create" && writer === "tool") {
		for (const id of op.taskIds) {
			const why = bindingChange(undefined, after.tasks.find((t) => t.id === id)?.metadata?.[BOUND_BRANCH]);
			if (why) return `#${id}: ${why}.`;
		}
		return undefined;
	}
	if (op.kind !== "update" || !op.changed) return undefined;
	const prev = before.tasks.find((t) => t.id === op.id);
	const next = after.tasks.find((t) => t.id === op.id);
	if (!prev || !next) return undefined;
	const open = prev.status === "pending" || prev.status === "in_progress";
	if (open && writer === "tool" && next.status !== "deleted") {
		const was = prev.metadata?.[BOUND_BRANCH], now = next.metadata?.[BOUND_BRANCH];
		const why = bindingChange(was, now) ?? (await repoChange(was, now));
		if (why) return `#${next.id} is still open: ${why}. A binding (metadata.boundBranch) stays as it was made until the todo completes; delete the todo if it is wrong.`;
		// A legacy anchor keeps its rule; a check's commands lock in the reducer, and may be re-anchored once before their first witnessed run.
		const anchor = boundBranchOf(prev) && !next.check ? anchorChange(prev.anchor, next.anchor) : undefined;
		if (anchor) return `#${next.id} is still open and bound to a branch: ${anchor}. A witnessed run must run the anchor's command as it stood; delete the todo if it is wrong.`;
		const reanchored = next.check?.reanchor && !prev.check?.reanchor ? witnessedBefore(prev, [...runs(), ...fails()]) : undefined;
		if (reanchored) return `#${next.id}: its check's command was already witnessed ("${reanchored.command}" at ${reanchored.at}); a re-anchor is allowed only before the first witnessed run. Delete the todo if its commands are wrong.`;
	}
	if (next.status !== "completed") return undefined;
	if (declaresVoid(next.metadata)) {
		const conflict = voidConflict(next.metadata);
		if (conflict) return `#${next.id}: ${conflict}.`;
		if (input.evidence?.some(e => e.result === "pass")) return `#${next.id}: a void completion cannot append passing evidence.`;
		if (open && !declaresVoid(input.metadata)) return `#${next.id}: declare the void outcome in the completing update, or remove the void marker to complete normally.`;
		return undefined; // No success to prove; do not read witnesses or report a passing run.
	}
	if (prev.status === "completed") {
		return declaresVoid(prev.metadata) ? `#${next.id}: a completed void todo must keep its void outcome.` : undefined;
	}
	const binding = boundBranchOf(next);
	// Judged against the check as it stood before this call: a completing update cannot bring its own commands or drop a verdict. It
	// may record a verdict.
	const judged: Task = { ...next, anchor: prev.anchor, ...(prev.check ? { check: prev.check } : {}) };
	if (!prev.check) delete judged.check;
	// A completing call may also edit the binding or task. Never judge it with the previous version's inherited proof.
	const reason = binding ? await judge(judged, binding, { ...scopedProof(next, runs(), fails(), impacts()), records: next.check?.recorded, ...(self === undefined ? {} : { self }), ...(gaps ? { gaps } : {}) }, report) : undefined;
	return reason && sanitizeTerminalText(reason);
}

/** The first witnessed run, passing or failing, of one of bound `task`'s commands on its branch, if any. */
function witnessedBefore(task: Task, runs: readonly Witness[]): Witness | undefined {
	const binding = boundBranchOf(task);
	const commands = commandsOf(task);
	if (!binding || !commands) return undefined;
	return runs.find((run) => {
		if (neverRan(run)) return false;
		const plan = checkRun(run.command);
		return !!plan && matchedParts(plan, commands).length > 0 && run.heads.some((h) => h.repo === binding.repo && h.ref === binding.ref);
	});
}

/**
 * A check's phase, derived from the task, this session's witnessed runs, and its bound branch; nothing stores it.
 *
 *   none: no check. draft: a check, not locked. locked: bound or no longer pending, a `new` command still lacks its failing run.
 *   armed: every `new` command was seen failing (or there is none). shown: every command witnessed green on the bound head, every
 *   required verdict recorded as passing.
 */

import type { RunnerOutcome, Task, VerdictRecord } from "../tool/types.ts";
import { beganOf } from "./began.ts";
import { checkOf, isLocked, type Requirement, requirementOf, runnerOutcome, verdictsPassed } from "./check.ts";
import { commitOf, commonDirOf, contains, GitReadError } from "./git-branch.ts";
import { type BoundBranch, boundBranchOf } from "./head-evidence.ts";
import { type ImpactFact, scopedProof } from "./impact.ts";
import { carried, carryHint, type Reused } from "./reuse.ts";
import { attemptRef, type AttemptRef, checkRun, coverage, matchedParts, type Witness } from "./witness.ts";

export type Phase = "none" | "draft" | "locked" | "armed" | "shown";

export interface CheckFacts {
	phase: Phase;
	binding?: BoundBranch;
	/** The bound branch's head, when it could be read. */
	head?: string;
	/** Why the branch could not be read. */
	readError?: string;
	/** Per command: the witness adopted on this head, or false. The same call may serve several commands or tasks. */
	green: Array<AttemptRef | false>;
	/** The original execution stays in green. This is the separate reason it counts here. */
	reused?: Array<Reused | undefined>;
	carry?: string;
	/** Per `new` command: the failing witness on the branch's own work, or false. */
	red: Array<AttemptRef | false>;
	/** Per verdict of the check: its latest record. */
	records: Array<VerdictRecord | undefined>;
	/** A runner check: the outcome its runner wrote, `null` when none yet. */
	runner?: RunnerOutcome | null;
}

/**
 * Whether a runner's outcome shows its check: it passed, and on a bound todo it names no head or the bound head `head`. A void outcome
 * never shows it.
 */
export function runnerShows(outcome: RunnerOutcome | undefined | null, bound: boolean, head: string | undefined): boolean {
	if (outcome?.outcome !== "passed") return false;
	return !bound || !outcome.head || (!!head && head.startsWith(outcome.head));
}

/** Whether witnessed failing run `run` ran command `command` alone. A failing batch cannot say which step failed. */
const ranAlone = (run: Witness, command: string) => {
	const plan = checkRun(run.command);
	return !!plan && plan.steps.length === 1 && matchedParts(plan, [command]).length === 1;
};

/** The shell's exit codes for a command it could not run or find: no test failed. */
const NOT_RUN = [126, 127];

/**
 * The commits on which failing run `run` may show red for `task`, bound as `binding`: strictly after the binding's `start`; or
 * strictly after the commit the task began on (began.ts), if no other branch held the commit then. The binding may so come after the
 * red, even after the fix. A binding made by hand has no start and takes any commit. A git read that gives no answer throws a
 * `GitReadError`.
 */
export async function redCommits(task: Task, binding: BoundBranch, run: Witness): Promise<string[]> {
	const { uid } = task;
	if (NOT_RUN.includes(run.exitCode ?? 1) || (uid && run.uids && !run.uids.includes(uid))) return [];
	const heads = run.heads.filter((h) => h.ref === binding.ref);
	if (!heads.length) return [];
	// A run from before the binding names the shared git directory; a binding made by hand may name a checkout.
	const shared = await commonDirOf(binding.repo);
	const began = beganOf(task);
	const after = async (rev: string, sha: string) => {
		const from = await commitOf(binding.repo, rev);
		return !!from && from !== sha && (await contains(binding.repo, from, sha));
	};
	const commits: string[] = [];
	for (const { repo, sha, unshared } of heads) {
		if (repo !== binding.repo && repo !== shared) continue;
		if (!binding.start || (await after(binding.start, sha)) || (unshared && began && began.repo === shared && (await after(began.sha, sha)))) commits.push(sha);
	}
	return commits;
}

/**
 * For each command of `req`, whether it is a `new` command seen failing: a witnessed failing run of it alone, on a commit that may show it
 * (`redCommits`) and is an ancestor of, or is, `head`. A git read that gives no answer throws a `GitReadError`.
 */
export async function redsSeen(task: Task, req: Requirement, binding: BoundBranch, head: string, fails: readonly Witness[]): Promise<CheckFacts["red"]> {
	const seen: CheckFacts["red"] = req.commands.map(() => false);
	for (const i of req.fresh) {
		for (const run of fails) {
			if (!ranAlone(run, req.commands[i])) continue;
			for (const sha of await redCommits(task, binding, run)) if (await contains(binding.repo, sha, head)) seen[i] = attemptRef(run);
			if (seen[i]) break;
		}
	}
	return seen;
}

/** The phase and its facts for `task`, or `undefined` when it has no check. */
export async function checkFacts(task: Task, runs: readonly Witness[], fails: readonly Witness[], impacts: readonly ImpactFact[] = [], suggest = false): Promise<CheckFacts | undefined> {
	const read = checkOf(task);
	const req = requirementOf(task);
	if (!read || !req) return undefined;
	const binding = boundBranchOf(task);
	const facts: CheckFacts = {
		phase: "draft",
		...(binding ? { binding } : {}),
		green: req.commands.map(() => false),
		red: req.commands.map(() => false),
		records: verdictsPassed(read.check.verdicts ?? [], read.check.recorded),
	};
	if (req.runner) facts.runner = runnerOutcome(task) ?? null;
	if (binding) {
		try {
			const head = await commitOf(binding.repo, `refs/heads/${binding.ref}`);
			if (head && req.runner) facts.head = head;
			else if (head) {
				facts.head = head;
				// A change event may carry the proof the pre-update task was judged on.
				({ runs, fails, impacts } = scopedProof(task, runs, fails, impacts));
				const cov = coverage([], req.commands, runs, (h) => h.sha === head && h.ref === binding.ref && h.repo === binding.repo);
				const reused = carried(task.uid, binding, head, req.commands, runs, fails, impacts);
				if (reused.some(Boolean)) facts.reused = req.commands.map((_, i) => cov.source(head, i) ? undefined : reused[i]);
				facts.green = req.commands.map((_, i) => cov.source(head, i) ?? reused[i]?.source ?? false);
				facts.red = await redsSeen(task, req, binding, head, fails);
				if (suggest) facts.carry = await carryHint(binding, head, req.commands, req.commands.filter((_, i) => !facts.green[i]), runs, fails, impacts);
			}
		} catch (error) {
			if (!(error instanceof GitReadError)) throw error;
			facts.readError = error.message;
		}
	}
	if (!isLocked(task)) return facts;
	if (!req.fresh.every((i) => facts.red[i])) return { ...facts, phase: "locked" };
	// A runner check: a void outcome leaves it locked, as the runner will not show it; a passed one on the bound head shows it.
	if (req.runner && facts.runner?.outcome === "void") return { ...facts, phase: "locked" };
	const passed = verdictsPassed(req.verdicts, read.check.recorded).every((r) => r?.result === "pass");
	const ran = req.runner ? runnerShows(facts.runner, !!binding, facts.head) : facts.green.every(Boolean);
	return { ...facts, phase: ran && passed ? "shown" : "armed" };
}

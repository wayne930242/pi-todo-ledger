/**
 * A check's phase, derived from the task, this session's witnessed runs, and its bound branch; nothing stores it.
 *
 *   none: no check. draft: a check, not locked. locked: bound or no longer pending, a `new` command still lacks its failing run.
 *   armed: every `new` command was seen failing (or there is none). shown: every command witnessed green on the bound head, every
 *   required verdict recorded as passing.
 */

import type { RunnerOutcome, Task, VerdictRecord } from "../tool/types.ts";
import { checkOf, isLocked, type Requirement, requirementOf, runnerOutcome, verdictsPassed } from "./check.ts";
import { commitOf, contains, GitReadError } from "./git-branch.ts";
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

/** The shell's exit codes for a command it could not run or find: no test failed. */
const NOT_RUN = [126, 127];
/** Whether the shell never ran witnessed run `run`'s command: such a run proves nothing, red or green. */
export const neverRan = (run: Witness): boolean => run.exitCode !== undefined && NOT_RUN.includes(run.exitCode);
/** Whether witnessed failing run `run` ran command `command` alone, and the shell ran it at all. A failing batch cannot say which step failed. */
const ranAlone = (run: Witness, command: string) => {
	if (neverRan(run)) return false;
	const plan = checkRun(run.command);
	return !!plan && plan.steps.length === 1 && matchedParts(plan, [command]).length === 1;
};

const startOf = async (binding: BoundBranch) => binding.start ? await commitOf(binding.repo, binding.start) : undefined;

/** Whether `run` ran on a commit of the branch's own work up to `head`: after the binding's start, where it has one. */
async function onOwnWork(run: Witness, binding: BoundBranch, start: string | undefined, head: string): Promise<boolean> {
	for (const h of run.heads) {
		if (h.repo !== binding.repo || h.ref !== binding.ref) continue;
		if (binding.start && (!start || h.sha === start || !(await contains(binding.repo, start, h.sha)))) continue;
		if (await contains(binding.repo, h.sha, head)) return true;
	}
	return false;
}

/** The first of `commands` that a run on the branch's own work asked for and the shell never ran, with its exit code. */
export async function neverRanOf(commands: readonly string[], binding: BoundBranch, head: string, fails: readonly Witness[]): Promise<{ command: string; exit: number | undefined } | undefined> {
	const start = await startOf(binding);
	for (const run of fails) {
		const plan = neverRan(run) && checkRun(run.command);
		const [i] = plan ? matchedParts(plan, commands) : [];
		if (i !== undefined && await onOwnWork(run, binding, start, head)) return { command: commands[i], exit: run.exitCode };
	}
	return undefined;
}

/**
 * For each command of `req`, whether it is a `new` command seen failing: a witnessed failing run of it alone, on a commit that descends
 * from the binding's `start` (without being it) and is an ancestor of, or is, `head`. A binding made by hand has no start; there the
 * commit need only be an ancestor of the head. A git read that gives no answer throws a `GitReadError`.
 */
export async function redsSeen(req: Requirement, binding: BoundBranch, head: string, fails: readonly Witness[]): Promise<CheckFacts["red"]> {
	const start = await startOf(binding);
	const seen: CheckFacts["red"] = req.commands.map(() => false);
	for (const i of req.fresh) {
		const command = req.commands[i];
		for (const run of fails) {
			if (!ranAlone(run, command)) continue;
			if (!(await onOwnWork(run, binding, start, head))) continue;
			seen[i] = attemptRef(run);
			break;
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
				facts.red = await redsSeen(req, binding, head, fails);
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

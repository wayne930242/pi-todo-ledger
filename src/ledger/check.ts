/**
 * A task's check (CONTRACT.md, Task check): how done is shown. This module is pure: it reads a legacy `anchor` as a check, validates and
 * merges what a caller sets, applies the lock rules, records verdicts, and renders `anchor` from the record. Git reads, witnessed runs
 * and the repository lookup live in check-status.ts and check-repo.ts.
 */

import { boundBranchError } from "./head-evidence.ts";
import {
	type Check,
	type CheckInput,
	type CheckVerdict,
	type RunnerOutcome,
	type Task,
	VERDICT_KINDS,
	type VerdictInput,
	type VerdictKind,
	type VerdictRecord,
} from "../tool/types.ts";
import { anchorParts, namesCommand, normalize } from "./witness.ts";

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const isKind = (x: unknown): x is VerdictKind => typeof x === "string" && (VERDICT_KINDS as readonly string[]).includes(x);

/** A check as the ledger reads it, and whether it was read from a legacy string `anchor` rather than set as `check`. */
export interface ReadCheck {
	check: Check;
	legacy: boolean;
}

/**
 * A legacy string anchor read as a check: its command parts become `commands`, the text left around them one `other` verdict.
 * An anchor with no command part reads as verdict-only.
 */
export function legacyCheck(anchor: string | undefined): Check | undefined {
	if (anchor === undefined || !anchor.trim()) return undefined;
	const parts = anchorParts(anchor);
	const rest = normalize(anchor.replace(/`([^`]+)`/g, (span, inner: string) => (parts?.includes(normalize(inner)) ? " " : span)));
	const verdicts: CheckVerdict[] = /[\p{L}\p{N}]/u.test(rest) ? [{ kind: "other", text: rest }] : [];
	const check: Check = {};
	if (parts) check.commands = parts;
	if (verdicts.length) check.verdicts = verdicts;
	return parts || verdicts.length ? check : undefined;
}

/** The task's check: its `check`, or its legacy `anchor` read as one; `undefined` when it has neither. */
export function checkOf(task: Task | undefined): ReadCheck | undefined {
	if (!task) return undefined;
	if (task.check) return { check: task.check, legacy: false };
	const check = legacyCheck(task.anchor);
	return check ? { check, legacy: true } : undefined;
}

/** The commands a witnessed run must run, whitespace normalized; `undefined` when there are none. */
export function commandsOf(task: Task | undefined): string[] | undefined {
	if (!task) return undefined;
	if (!task.check) return anchorParts(task.anchor);
	const commands = (task.check.commands ?? []).map(normalize);
	return commands.length ? [...new Set(commands)] : undefined;
}

/** What completing the task asks for. */
export interface Requirement {
	commands: string[];
	/** A runner check: who runs it and where its outcome lives. It has no commands. */
	runner?: { name: string; result: string };
	/** Indexes of `commands` that need a recorded failing run first. */
	fresh: number[];
	/** The verdicts that must be recorded as passing. */
	verdicts: CheckVerdict[];
	legacy: boolean;
}

/**
 * What completing `task` asks for, or `undefined` for a task with no check. A check read from a legacy anchor that names commands keeps
 * the legacy rule, so existing sessions complete as before: its commands alone complete it, and the verdict read from the text around
 * them does not gate. One with no command part is verdict-only.
 */
export function requirementOf(task: Task): Requirement | undefined {
	const read = checkOf(task);
	if (!read) return undefined;
	const commands = commandsOf(task) ?? [];
	const verdicts = read.legacy && commands.length ? [] : (read.check.verdicts ?? []);
	const fresh = read.legacy ? [] : (read.check.new ?? []).filter((i) => i < commands.length);
	const { runner, result } = read.check;
	return { commands, fresh, verdicts, legacy: read.legacy, ...(runner && result ? { runner: { name: runner, result } } : {}) };
}

/**
 * The outcome a runner check's runner wrote on `task`, read at its `result` path: `undefined` when the task has no runner check or the
 * path holds no outcome of the shape sb writes (`{ outcome: "passed" | "failed" | "void", head?, at }`).
 */
export function runnerOutcome(task: Task): RunnerOutcome | undefined {
	const path = task.check?.runner ? task.check.result : undefined;
	if (!path) return undefined;
	let value: unknown = task;
	for (const key of path.split(".")) value = isRecord(value) ? value[key] : undefined;
	if (!isRecord(value) || !["passed", "failed", "void"].includes(value.outcome as string)) return undefined;
	return {
		outcome: value.outcome as RunnerOutcome["outcome"],
		...(typeof value.head === "string" && SHA.test(value.head) ? { head: value.head.toLowerCase() } : {}),
		...(typeof value.at === "string" ? { at: value.at } : {}),
	};
}

/** For each verdict, whether its latest record passed: a later fail overrides an earlier pass. */
export function verdictsPassed(verdicts: readonly CheckVerdict[], records: readonly VerdictRecord[] | undefined): Array<VerdictRecord | undefined> {
	return verdicts.map((v) => [...(records ?? [])].reverse().find((r) => r.kind === v.kind && r.text === v.text));
}

/** Locked: bound to a branch, or no longer pending. Only `commands` (and `new`, which indexes them) lock. */
export function isLocked(task: Task): boolean {
	return task.status !== "pending" || boundBranchError(task.metadata?.boundBranch) === undefined;
}

const clean = (text: string) => normalize(text.replace(/`/g, "'"));
const verdictLabel = (kind: VerdictKind) => `${kind[0].toUpperCase()}${kind.slice(1)} verdict`;

/**
 * The readable `anchor` rendered from a check, for v1 readers: each command in its own code span, then the verdicts and setup as text
 * without code spans, so neither reads as a command to witness. Each verdict reads `Review verdict: …`: anchorloop's close guard takes
 * an anchor without code spans that opens with a capitalized word before a lowercase one as prose, never as one command.
 */
export function renderAnchor(check: Check): string {
	const parts: string[] = [];
	if (check.runner) parts.push(`Run by ${clean(check.runner)}, outcome in ${clean(check.result ?? "")}`);
	if (check.commands?.length) parts.push(check.commands.map((c) => `\`${c}\``).join(" "));
	if (check.verdicts?.length) parts.push(check.verdicts.map((v) => `${verdictLabel(v.kind)}: ${clean(v.text)}`).join("; "));
	if (check.setup?.length) parts.push(`setup: ${check.setup.map(clean).join("; ")}`);
	return parts.join(" · ");
}

const CHECK_FIELDS = ["setup", "commands", "verdicts", "new", "reanchor", "runner", "result"];
const RUNNER_NAME = /^[a-z][a-z0-9-]*$/;
const RESULT_PATH = /^metadata(\.[A-Za-z_][A-Za-z0-9_-]*)+$/;
/** Cross-field rule on a complete check (after merging partial updates, or on import). */
export function runnerResultError({ id, check }: Pick<Task, "id" | "check">): string | undefined {
	const { runner, result } = check ?? {};
	if ((runner === undefined) !== (result === undefined)) return `#${id}: check.runner and result go together: the runner, and the path under metadata where it writes its outcome`;
	if (runner && !result?.startsWith(`metadata.${runner}.`)) return `#${id}: check.result for runner ${runner} must name a field below "metadata.${runner}", such as "metadata.${runner}.result"`;
	return undefined;
}

const ONE_COMMAND =
	"write one command per entry, with its arguments (\"npm test\", not \"npm test && npm run check\"): a path such as ./scripts/check.sh, or a lower-case name with at least one argument; no pipes, chains, expansions or backticks";

function commandListError(value: unknown, field: string): string | undefined {
	if (!Array.isArray(value)) return `check.${field} must be a list of commands`;
	for (const [i, entry] of value.entries()) {
		if (typeof entry !== "string" || !entry.trim()) return `check.${field}[${i}] must be a non-empty string`;
		// An explicit command can name the whole pytest suite without making one-word legacy spans into commands.
		if (field === "commands" && entry.trim() === "pytest") continue;
		if (entry.includes("`") || !namesCommand(entry)) return `check.${field}[${i}] ${JSON.stringify(entry)} is not one command: ${ONE_COMMAND}`;
	}
	return undefined;
}

/** Why `value` is no `check` a caller may set, by shape alone. */
export function checkInputError(value: unknown): string | undefined {
	if (!isRecord(value)) return "check must be an object { setup?, commands?, verdicts?, new?, reanchor? } or { runner, result, verdicts? }";
	const extra = Object.keys(value).filter((k) => !CHECK_FIELDS.includes(k));
	if (extra.length) {
		const owned = extra.includes("recorded") ? "; recorded verdicts are written with the verdict parameter" : "";
		return `check: unknown field ${extra.map((k) => `"${k}"`).join(", ")} (known: ${CHECK_FIELDS.join(", ")})${owned}`;
	}
	for (const field of ["setup", "commands"] as const) {
		if (value[field] !== undefined) {
			const error = commandListError(value[field], field);
			if (error) return error;
		}
	}
	if (value.verdicts !== undefined) {
		if (!Array.isArray(value.verdicts)) return "check.verdicts must be a list";
		for (const [i, v] of value.verdicts.entries()) {
			if (!isRecord(v) || !isKind(v.kind) || typeof v.text !== "string" || !v.text.trim()) {
				return `check.verdicts[${i}] must be { kind: ${VERDICT_KINDS.join(" | ")}, text }`;
			}
		}
	}
	if (value.new !== undefined && (!Array.isArray(value.new) || !value.new.every((i) => Number.isSafeInteger(i) && (i as number) >= 0))) {
		return "check.new must be a list of indexes into check.commands";
	}
	if (value.reanchor !== undefined && !(isRecord(value.reanchor) && Object.keys(value.reanchor).join() === "why" && typeof value.reanchor.why === "string" && value.reanchor.why.trim())) {
		return "check.reanchor must be { why }: the ledger records the commands it replaces and the time";
	}
	if (value.runner !== undefined && !(typeof value.runner === "string" && RUNNER_NAME.test(value.runner))) return 'check.runner must be a lowercase name, such as "sb"; put shell commands in check.commands, e.g. ["npm test"]';
	if (value.result !== undefined && !(typeof value.result === "string" && RESULT_PATH.test(value.result))) {
		return 'check.result must name a path under metadata where the runner writes its outcome, such as "metadata.sb.result"';
	}
	return undefined;
}

const SHA = /^[0-9a-f]{7,64}$/i;

/** Why `value` is no `verdict` a caller may record, by shape alone; `now` bounds its time as for evidence. */
export function verdictInputError(value: unknown, now: string, futureToleranceMs: number): string | undefined {
	if (!isRecord(value)) return "verdict must be an object { index, who, result, head?, at? }";
	if (!Number.isSafeInteger(value.index) || (value.index as number) < 0) return "verdict.index must be an index into check.verdicts";
	if (typeof value.who !== "string" || !value.who.trim()) return "verdict.who must name who gave it";
	if (value.result !== "pass" && value.result !== "fail") return 'verdict.result must be "pass" or "fail"';
	if (value.head !== undefined && !(typeof value.head === "string" && SHA.test(value.head.trim()))) return "verdict.head must be a commit sha (7 to 64 hex digits)";
	if (value.at !== undefined && (typeof value.at !== "string" || Number.isNaN(Date.parse(value.at)))) return "verdict.at must be an ISO 8601 time";
	if (value.at !== undefined && Date.parse(value.at as string) > Date.parse(now) + futureToleranceMs) return "verdict.at must not be in the future";
	return undefined;
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));
const freshCommands = (check: Check) => (check.new ?? []).map((i) => normalize(check.commands?.[i] ?? ""));

type Outcome = { check: Check } | { error: string };

/**
 * `current`'s check after a caller sets `input`: each given field replaces that field of the check it has (or its legacy anchor read as
 * one). While the task is locked, `commands` and `new` change only through one recorded re-anchor (`input.reanchor`); a locked task whose
 * check had no command, and was never re-anchored, may gain commands once without one. Whether a witnessed run already happened is judged at the commit
 * (head-evidence.ts), where this session's runs are read.
 */
export function applyCheck(current: Task, input: CheckInput, now: string): Outcome {
	const who = `#${current.id}`;
	const base = checkOf(current)?.check ?? {};
	const next: Check = structuredClone(base);
	if (input.setup !== undefined) next.setup = input.setup.map(normalize);
	if (input.commands !== undefined) next.commands = [...new Set(input.commands.map(normalize))];
	if (input.verdicts !== undefined) next.verdicts = input.verdicts.map((v) => ({ kind: v.kind, text: v.text.trim() }));
	if (input.new !== undefined) next.new = [...new Set(input.new)].sort((a, b) => a - b);
	if (input.runner !== undefined) next.runner = input.runner;
	if (input.result !== undefined) next.result = input.result;
	for (const field of ["setup", "commands", "verdicts", "new"] as const) if (next[field]?.length === 0) delete next[field];
	const runnerError = runnerResultError({ id: current.id, check: next });
	if (runnerError) return { error: runnerError };
	if (next.runner !== undefined && (next.commands?.length || next.setup?.length || next.new?.length)) {
		return { error: `${who}: a runner check has no commands, setup or new: its runner (${next.runner}) runs it, and the ledger reads its outcome at ${next.result}` };
	}
	if (checkOf(current) && isLocked(current) && (base.runner !== next.runner || base.result !== next.result)) {
		return { error: `${who} is locked: a runner check's runner and result lock with it, and a check cannot become or stop being one while the todo is open` };
	}
	const outOfRange = (next.new ?? []).find((i) => i >= (next.commands?.length ?? 0));
	if (outOfRange !== undefined) return { error: `${who}: check.new names index ${outOfRange}, but check.commands has ${next.commands?.length ?? 0} entries; set new with the commands it indexes` };
	if (!next.commands?.length && !next.verdicts?.length && !next.runner) return { error: `${who}: a check needs at least one command or verdict (or a runner); setup alone shows nothing` };
	const was = commandsOf(current) ?? [];
	const now_ = commandsOf({ ...current, check: next }) ?? [];
	const changed = !sameSet(was, now_) || !sameSet(freshCommands(base), freshCommands(next));
	// A locked check with no command may gain commands once; one whose commands were re-anchored (to none, too) has used its change.
	const lockedChange = isLocked(current) && changed && (was.length > 0 || base.reanchor !== undefined);
	if (input.reanchor && !lockedChange) {
		return { error: `${who}: check.reanchor is recorded only when the commands of a locked check change; nothing to re-anchor` };
	}
	delete next.reanchor;
	if (base.reanchor) next.reanchor = base.reanchor;
	if (lockedChange) {
		const state = boundBranchError(current.metadata?.boundBranch) === undefined ? "bound to a branch" : current.status.replace("_", " ");
		if (base.reanchor) {
			return { error: `${who} is ${state} and its check was already re-anchored once (at ${base.reanchor.at}, from ${base.reanchor.from.map((c) => `"${c}"`).join(", ")}): its commands cannot change again while it is open; delete the todo if they are wrong` };
		}
		if (!input.reanchor) {
			return { error: `${who} is ${state}, so its check's commands ${was.map((c) => `"${c}"`).join(" and ")} are locked. Change them once, before their first witnessed run, by sending check.reanchor: { why } with the new commands` };
		}
		next.reanchor = { from: was, at: now, why: input.reanchor.why.trim() };
	}
	return { check: next };
}

/** `current`'s check with a verdict recorded on `check.verdicts[input.index]`; a bound task's verdict names the head it judged. */
export function recordVerdict(current: Task, check: Check | undefined, input: VerdictInput, now: string, bound: boolean): Outcome {
	const who = `#${current.id}`;
	if (!check) return { error: `${who} has no check to record a verdict on` };
	const verdicts = check.verdicts ?? [];
	const verdict = verdicts[input.index];
	if (!verdict) {
		const listed = verdicts.length ? verdicts.map((v, i) => `${i} ${v.kind}`).join(", ") : "none";
		return { error: `${who}: verdict.index ${input.index} names no verdict of its check (verdicts: ${listed})` };
	}
	if (bound && input.head === undefined) return { error: `${who} is bound to a branch: verdict.head must name the commit the verdict judged` };
	const record: VerdictRecord = {
		kind: verdict.kind,
		text: verdict.text,
		who: input.who.trim(),
		result: input.result,
		...(input.head !== undefined ? { head: input.head.trim().toLowerCase() } : {}),
		at: input.at === undefined ? now : new Date(input.at).toISOString(),
	};
	return { check: { ...check, recorded: [...(check.recorded ?? []), record] } };
}

/**
 * The verdicts read from a legacy anchor's text that a change made gate: the first `check` set over an anchor with commands keeps the
 * text's `other` verdict, which did not gate under the legacy rule and gates under the check's. A gate change its result names.
 */
export function gainedVerdicts(prev: Task | undefined, next: Task | undefined): CheckVerdict[] {
	const read = checkOf(prev);
	if (!prev || !read?.legacy || !next?.check) return [];
	const gated = requirementOf(prev)?.verdicts ?? [];
	const gating = requirementOf(next)?.verdicts ?? [];
	const same = (a: CheckVerdict) => (b: CheckVerdict) => a.kind === b.kind && a.text === b.text;
	return (read.check.verdicts ?? []).filter((v) => !gated.some(same(v)) && gating.some(same(v)));
}

/** The verdicts a change removed from a locked task's check: a gate change its result names. */
export function removedVerdicts(prev: Task | undefined, next: Task | undefined): CheckVerdict[] {
	if (!prev || !next || !isLocked(prev) || !next.check) return [];
	const required = requirementOf(prev)?.verdicts ?? [];
	const kept = next.check.verdicts ?? [];
	return required.filter((v) => !kept.some((k) => k.kind === v.kind && k.text === v.text));
}

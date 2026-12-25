/**
 * A `todo/witness` entry records a successful bash or monitor check on this session's branch. Its checks can cover an anchor
 * directly on the bound head or corroborate an evidence entry. This module reads the entries and compares commands, not git.
 */

import { sid } from "../state/store.ts";
import type { Evidence } from "../tool/types.ts";
import type { NamespaceValidator } from "./contract.ts";
import { observedResults } from "./monitor-witness.ts";

export const WITNESS_ENTRY_TYPE = "todo/witness";

/**
 * A failing run of a check command written for its todo (`check.new`), recorded the same way as a passing one. A separate entry type, so
 * a reader that knows only `todo/witness` never takes a failure for a pass.
 */
export const WITNESS_FAIL_ENTRY_TYPE = "todo/witness-fail";

/** A bound branch's head, read right after the run finished. */
export interface WitnessHead {
	repo: string;
	ref: string;
	sha: string;
	/** On a failing run: no other branch held the commit when it ended (`onlyOn`). Entries of 0.23.0 and older lack it. */
	unshared?: true;
}

/** In-memory proof scope only. Neither imported metadata nor a serialized witness can set this key. */
export const ROTATED = Symbol("verified rotation");

/** One execution can serve many checks. A retry has a new call id. */
export interface AttemptRef {
	session: string;
	toolCallId: string;
}

export const attemptRef = ({ session, toolCallId }: AttemptRef): AttemptRef => ({ session, toolCallId });

/** A bash call or MonitorCreate monitor this session witnessed on a clean checkout. */
export interface Witness extends AttemptRef {
	v: 1;
	monitorId?: string;
	/** Only a stable monitor can finish in a verified successor. Its launching session never changes. */
	waitId?: string;
	observer?: string;
	exitCode?: number;
	/** On a failing run: the uids of the open todos it ran a command of; it shows red for no other. Entries of 0.23.0 and older lack it. */
	uids?: string[];
	/** The command as the tool ran it. */
	command: string;
	/** ISO 8601 time the run was recorded. */
	at: string;
	/** The checkout the command ran in: the session's cwd, or the directory of its leading `cd`. */
	checkout?: string;
	/** Extra source-time integrity checks passed before and after this run. Never inferred for older journals. */
	impactSource?: true;
	/** The head the checkout had before and after the run, once per open bound todo's branch whose head it was. */
	heads: WitnessHead[];
	[ROTATED]?: { source: boolean; matches: (task: import("../tool/types.ts").Task) => boolean };
}

/** Commands longer than this are not recorded: a check run is never one, and each record stays small. */
export const MAX_WITNESSED_COMMAND = 8192;

/** The key reserved for witnessed runs: they are recorded by the ledger, never written through `todo`. */
export const WITNESSED = "witnessed";

export const refuseWitnessed: NamespaceValidator = (value) =>
	value === undefined ? undefined : `runs are witnessed by the ledger itself from this session's own bash results (${WITNESS_ENTRY_TYPE} entries), never written through todo`;

const record = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const FULL_SHA = /^[0-9a-f]{40,64}$/;
const SHA = /^[0-9a-f]{7,64}$/;

export function isWitness(data: unknown): data is Witness {
	return (
		record(data) && data.v === 1 && typeof data.session === "string" && typeof data.toolCallId === "string" && typeof data.command === "string" && typeof data.at === "string" &&
		(data.checkout === undefined || typeof data.checkout === "string") &&
		Array.isArray(data.heads) && data.heads.every((h) => record(h) && typeof h.repo === "string" && typeof h.ref === "string" && typeof h.sha === "string" && FULL_SHA.test(h.sha))
	);
}

type SessionCtx = { sessionManager: { getSessionId(): string; getBranch(): Iterable<unknown> } };

function entriesOn(ctx: SessionCtx, type: string): Witness[] {
	const session = sid(ctx);
	const runs: Witness[] = [];
	for (const entry of ctx.sessionManager.getBranch()) {
		if (!record(entry) || entry.type !== "custom" || entry.customType !== type) continue;
		if (isWitness(entry.data) && entry.data.session === session) runs.push(entry.data);
	}
	return runs;
}

/** This session's witnessed runs on the branch pi is on, oldest first. */
export function witnessesOn(ctx: SessionCtx): Witness[] {
	return entriesOn(ctx, WITNESS_ENTRY_TYPE);
}

/** This session's witnessed failing runs of `check.new` commands on the branch pi is on, oldest first. */
export function failuresOn(ctx: SessionCtx): Witness[] {
	return entriesOn(ctx, WITNESS_FAIL_ENTRY_TYPE);
}

export const ATTEMPT_ENTRY_TYPE = "todo/attempt";

/** Only the cases that have no witness entry. This record cannot express a pass or a red. */
export type Unwitnessed = { outcome: "failed"; exitCode: number } | { outcome: "cancelled" | "unknown" | "unverified" };

export type VerificationAttempt = AttemptRef & { at: string; tool: "bash" | "MonitorCreate"; monitorId?: string } & (
	| (Unwitnessed & { proof?: never })
	| { outcome: "passed"; proof: "green" }
	| { outcome: "failed"; exitCode: number; proof: "red" }
);

/** Read only terminal facts on this branch. Never copy the witness's command, checkout or arbitrary fields into the count. */
export function verificationAttemptsOn(ctx: SessionCtx): VerificationAttempt[] {
	const session = sid(ctx);
	const byCall = new Map<string, VerificationAttempt>();
	let observed: Set<string> | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (!record(entry) || entry.type !== "custom") continue;
		const { customType, data } = entry;
		if (customType !== ATTEMPT_ENTRY_TYPE && customType !== WITNESS_ENTRY_TYPE && customType !== WITNESS_FAIL_ENTRY_TYPE) continue;
		if (!record(data) || data.v !== 1 || typeof data.session !== "string" || typeof data.toolCallId !== "string" || !data.toolCallId || typeof data.at !== "string") continue;
		if (data.session !== session && (data.observer !== session || typeof entry.id !== "string" || !(observed ??= observedResults(ctx.sessionManager)).has(entry.id))) continue;
		const { toolCallId, at, monitorId, exitCode, outcome } = data;
		const key = JSON.stringify([data.session, toolCallId]);
		if (byCall.has(key) || (monitorId !== undefined && typeof monitorId !== "string")) continue;
		const tool = customType === ATTEMPT_ENTRY_TYPE ? data.tool : monitorId === undefined ? "bash" : "MonitorCreate";
		if (tool !== "bash" && tool !== "MonitorCreate") continue;
		const base = { session: data.session, toolCallId, at, tool, ...(monitorId === undefined ? {} : { monitorId }) } as const;
		if (customType !== ATTEMPT_ENTRY_TYPE) {
			if (!isWitness(data) || !data.heads.length) continue;
			if (customType === WITNESS_ENTRY_TYPE && exitCode === undefined) byCall.set(key, { ...base, outcome: "passed", proof: "green" });
			else if (customType === WITNESS_FAIL_ENTRY_TYPE && positiveExit(exitCode)) byCall.set(key, { ...base, outcome: "failed", exitCode, proof: "red" });
		} else if (outcome === "failed" && positiveExit(exitCode)) byCall.set(key, { ...base, outcome, exitCode });
		else if (outcome === "unknown" || outcome === "cancelled" || outcome === "unverified") byCall.set(key, { ...base, outcome });
	}
	return [...byCall.values()];
}

export const positiveExit = (code: unknown): code is number => typeof code === "number" && Number.isSafeInteger(code) && code > 0;

/** `text` with every run of whitespace made one space. */
export const normalize = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * Whether code span `span` names a command: it is a plain run (parseRun; a leading `cd <dir> &&` is set aside), and after any `NAME=value`
 * assignments its first word is either a path that starts with `./`, `../`, `/` or `~/`, or a lower-case name (letters, digits, `_`, `+`,
 * `-`; no `.` or `/`) followed by at least one argument. A span such as `feat/x`, `package.json`, `metadata.boundBranch`, or one word
 * (`main`, `src`, `true`) names no command.
 */
export function namesCommand(span: string): boolean {
	const run = parseRun(span);
	if (!run) return false;
	const words = run.words.slice(run.words.findIndex((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)));
	const first = words[0] ?? "";
	if (/^(\.{1,2}|~)?\/\S/.test(first)) return true;
	return /^[a-z0-9_][a-z0-9_+-]*$/.test(first) && words.length > 1;
}

/**
 * The command parts of an anchor, whitespace normalized: its code spans that name a command (`` `npm test` ``, namesCommand).
 * `undefined` when it has none, as for prose and for no anchor: a todo bound to a branch then cannot complete (head-evidence.ts).
 */
export function anchorParts(anchor: string | undefined): string[] | undefined {
	const spans = [...(anchor ?? "").matchAll(/`([^`]+)`/g)].map((m) => normalize(m[1])).filter(namesCommand);
	return spans.length ? [...new Set(spans)] : undefined;
}

/** One shell token: an operator, or a word as written (quotes kept). */
interface Token {
	op?: string;
	word?: string;
	start: number;
	end: number;
}

/** Operators, longest first. */
const OPS = ["&>>", "&&", "||", ";;", "|&", "&>", ">>", ">&", ">|", "<<", "<&", "<>", "&", "|", ";", "(", ")", "<", ">", "\n"];
const opAt = (command: string, i: number) => OPS.find((op) => command.startsWith(op, i));
const blank = (c: string) => c === " " || c === "\t" || c === "\r";

interface Rejection { why: string }

/** Hints may skip a simple variable or substitution as an opaque word fragment, never as evidence or a command position. */
function lex(command: string, hints = false): { tokens: Token[]; why?: string } {
	const tokens: Token[] = [];
	const expansion = /\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\}|\([\w@./:+ \t-]+\))/y;
	const expansionEnd = (i: number) => {
		expansion.lastIndex = i;
		return hints && expansion.test(command) ? expansion.lastIndex : 0;
	};
	let i = 0;
	while (i < command.length) {
		if (blank(command[i])) {
			i++;
			continue;
		}
		const op = opAt(command, i);
		if (op) {
			tokens.push({ op, start: i, end: i + op.length });
			i += op.length;
			continue;
		}
		const start = i;
		while (i < command.length && !blank(command[i]) && !opAt(command, i)) {
			const c = command[i];
			if (c === "$" || c === "`") {
				const end = expansionEnd(i);
				if (!end) return { tokens, why: "shell expansion is not allowed" };
				i = end;
				continue;
			}
			if (c === "'") {
				const close = command.indexOf("'", i + 1);
				if (close < 0) return { tokens, why: "unclosed single quote" };
				i = close + 1;
			} else if (c === '"') {
				let j = i + 1;
				for (; j < command.length && command[j] !== '"'; j++) {
					if (command[j] === "$" || command[j] === "`") {
						const end = expansionEnd(j);
						if (!end) return { tokens, why: "shell expansion is not allowed" };
						j = end - 1;
					}
					if (command[j] === "\\") j++;
				}
				if (j >= command.length) return { tokens, why: "unclosed double quote" };
				i = j + 1;
			} else i += c === "\\" ? 2 : 1;
		}
		tokens.push({ word: command.slice(start, i), start, end: i });
	}
	return { tokens };
}

const SEGMENT_BOUNDARIES = new Set(["&&", "||", ";", "&", "|", "|&", "(", "\n"]);

/** Unsupported shell forms: hint only for an anchor prefix in command position, never use a partial parse as evidence. */
export function mentionedParts(command: string, parts: readonly string[]): string[] {
	const { tokens } = lex(command, true);
	const starts: number[] = [];
	let atStart = true, comment = false;
	for (const [i, token] of tokens.entries()) {
		if (token.op === "\n") comment = false;
		if (token.word?.startsWith("#")) comment = true;
		if (comment) continue;
		if (token.op === "<<") break; // Do not treat a here-document's body as shell commands.
		if (atStart && token.word) starts.push(i);
		atStart = SEGMENT_BOUNDARIES.has(token.op ?? "");
	}
	return [...new Set(parts)].filter((part) => {
		const words = parseRun(part)?.words;
		return words && starts.some((i) => words.every((word, k) => tokens[i + k]?.word === word));
	});
}

/** Redirections a run may end with: they change where output goes, not how the command exits. */
const REDIRECTS = new Set([">", ">>", ">&", "&>", "&>>", ">|", "<", "<>"]);
/** Words that make a command print help or a version instead of running its check. */
const HELP = new Set(["--help", "-h", "--version"]);

const unquote = (word: string) => word.replace(/^(['"])(.*)\1$/s, "$2");

/** A run read as one plain command: the directory of one leading `cd <dir> &&`, and the words after it, trailing redirections dropped. */
export interface PlainRun {
	cd?: string;
	words: string[];
	/** `words` joined by one space. */
	core: string;
}

/**
 * `command` as one plain command, or the syntax that disqualifies it. One leading `cd <dir> &&` and trailing redirections
 * (`2>&1`, `> log`, `>>log`) are set aside; what remains must be words only: no other operator (`;`, `|`, `&&`, `||`, `&`, `(`, a
 * newline), no expansion, no comment, no group or negation, so no function, alias or trap can stand in for the command.
 */
function readPlainRun(command: string): PlainRun | Rejection {
	const { tokens, why } = lex(command.trim());
	if (why) return { why };
	let from = 0;
	let cd: string | undefined;
	if (tokens[0]?.word === "cd" && tokens[1]?.word && tokens[2]?.op === "&&") {
		cd = unquote(tokens[1].word);
		from = 3;
	}
	let to = tokens.length;
	while (to - from >= 3 && tokens[to - 1].word && REDIRECTS.has(tokens[to - 2].op ?? "")) {
		to -= 2;
		const fd = tokens[to - 1];
		if (fd.word && /^\d+$/.test(fd.word) && fd.end === tokens[to].start && to - 1 > from) to -= 1;
	}
	const words = tokens.slice(from, to);
	if (!words.length) return { why: "missing check command" };
	for (const { word, op } of words) {
		if (!word) return { why: `shell operator ${JSON.stringify(op)} is not allowed in a plain check` };
		if (word.startsWith("#") || word === "{" || word === "}" || word === "!") return { why: `shell token ${JSON.stringify(word)} is not allowed in a plain check` };
	}
	const list = words.map((t) => t.word!);
	return { ...(cd === undefined ? {} : { cd }), words: list, core: list.join(" ") };
}

export function parseRun(command: string): PlainRun | undefined {
	const run = readPlainRun(command);
	return "why" in run ? undefined : run;
}

function asCheck(run: PlainRun): PlainRun | Rejection {
	const flag = run.words.find((w) => HELP.has(w));
	return flag ? { why: `step ${JSON.stringify(run.core)} requests help or version (${flag}) instead of running the check` } : run;
}

/** A plain command that requests no help or version. */
export function plainRun(command: string): PlainRun | undefined {
	const run = readPlainRun(command);
	return "why" in run || "why" in asCheck(run) ? undefined : run;
}

/**
 * Whether `command` runs the anchor command `part` alone: as plain runs, its words start with the part's (each side's leading `cd` set
 * aside), and the words after them are extra arguments other than `--help`, `-h` or `--version`.
 */
export function runsPart(command: string, part: string): boolean {
	const run = plainRun(command);
	return !!run && matchesPart(run, part);
}

function matchesPart(run: PlainRun, part: string): boolean {
	const want = parseRun(part);
	return !!want && run.words.length >= want.words.length && want.words.every((w, k) => run.words[k] === w);
}

/** The checks whose success a single tool exit can prove. No step may change the shell's directory or skip a later check. */
export interface CheckRun {
	cd?: string;
	pin?: string;
	steps: PlainRun[];
}

export function inspectCheckRun(command: string): CheckRun | Rejection {
	const one = readPlainRun(command);
	if (!("why" in one)) {
		const step = asCheck(one);
		return "why" in step ? step : { cd: one.cd, steps: [step] };
	}
	// No quoting, expansion or shell operators inside these steps. Only the literal HEAD assertion is stripped.
	const segments = command.replace(/^[ \t]+|[ \t\n]+$/g, "").split(/[ \t]*&&[ \t]*/);
	const reject = (step: string, why: string) => ({ why: `step ${JSON.stringify(step)}: ${why}` });
	if (segments.length < 2) return reject(segments[0], one.why);
	const cd = /^cd[ \t]+((?:\/|~\/|\.\.?\/)[\w./+@-]*)$/.exec(segments[0])?.[1];
	if (cd) segments.shift();
	else if (/^cd(?:[ \t]|$)/.test(segments[0])) return reject(segments[0], "batch cd needs one unquoted literal path starting with /, ~/, ./ or ../");
	const pin = /^test[ \t]+"\$\(git rev-parse HEAD\)"[ \t]+=[ \t]+([0-9a-f]{40}|[0-9a-f]{64})$/.exec(segments[0])?.[1];
	if (pin) segments.shift();
	else if (/^test(?:[ \t]|$)/.test(segments[0])) return reject(segments[0], 'HEAD pin must be test "$(git rev-parse HEAD)" = <full lowercase commit SHA>');
	if (!segments.length || !segments[0]) return { why: "missing check command after && or HEAD pin" };
	if (!pin && segments.length < 2) return reject(segments[0], one.why);
	const singlePinned = !!pin && segments.length === 1;
	const steps: PlainRun[] = [];
	for (const segment of segments) {
		if (/^(?:cd|pushd|popd)(?:[ \t]|$)/.test(segment)) return reject(segment, "only a leading cd may change the checkout directory");
		if (!/^[\w@./:+-]+(?:[ \t]+[\w@./:+-]+)*$/.test(segment)) return reject(segment, "a pinned or batch step must contain only literal words (letters, digits, _, @, ., /, :, + or -)");
		const words = segment.split(/[ \t]+/);
		if (!singlePinned && words[0] !== "npm" && words[0] !== "pnpm") return reject(segment, "every check in a batch must start with npm or pnpm; run setup in a separate call");
		if (!singlePinned && words.length < 2) return reject(segment, "a batch package check needs an argument");
		const step = asCheck({ words, core: words.join(" ") });
		if ("why" in step) return step;
		steps.push(step);
	}
	return { cd, pin, steps };
}

export function checkRun(command: string): CheckRun | undefined {
	const run = inspectCheckRun(command);
	return "why" in run ? undefined : run;
}

/** All steps must run declared parts of this anchor; unrelated setup is not a check. */
export function matchSteps(run: CheckRun, parts: readonly string[]): { hits: number[] } | { missedStep: number } {
	const hits = new Set<number>();
	for (const [k, step] of run.steps.entries()) {
		const matches = parts.flatMap((part, i) => matchesPart(step, part) ? [i] : []);
		if (!matches.length) return { missedStep: k };
		for (const i of matches) hits.add(i);
	}
	return { hits: [...hits] };
}

export function matchedParts(run: CheckRun, parts: readonly string[]): number[] {
	const match = matchSteps(run, parts);
	return "hits" in match ? match.hits : [];
}

/** Whether evidence `command` (normalized) names witnessed `run`: its whole command, or its plain command without the leading cd and redirections. */
const names = (command: string, run: Witness) => normalize(run.command) === command || parseRun(run.command)?.core === command;

/**
 * A commit is tested when witnessed runs cover every anchor part on it. Direct head witnesses need no evidence pointer;
 * for the existing merge exemptions and relocated repositories, a passing entry must still name the run and commit.
 */
export function coverage(evidence: readonly Evidence[], parts: readonly string[] | undefined, runs: readonly Witness[], direct?: (head: WitnessHead) => boolean) {
	const covered = new Map<string, Map<number, AttemptRef>>();
	const used = new Map<string, Array<{ command: string; checkout?: string; session: string; source?: boolean }>>();
	const misses: Array<{ sha: string; why: string }> = [];
	const add = (run: Witness, head: WitnessHead): boolean => {
		const plan = checkRun(run.command);
		const found = plan && parts ? matchedParts(plan, parts) : [];
		if (!found.length) return false;
		const set = covered.get(head.sha) ?? new Map<number, AttemptRef>();
		for (const k of found) if (!set.has(k)) set.set(k, attemptRef(run));
		covered.set(head.sha, set);
		const checks = used.get(head.sha) ?? [];
		if (!checks.some((r) => r.command === run.command && r.checkout === run.checkout && r.session === run.session)) checks.push({ command: run.command, checkout: run.checkout, session: run.session, ...(run[ROTATED]?.source && { source: true }) });
		used.set(head.sha, checks);
		return true;
	};
	// A witnessed run on the bound head is already proof, whether or not a hand-written entry names it.
	if (direct) for (const run of runs) for (const head of run.heads) if (direct(head)) add(run, head);
	for (const entry of evidence) {
		const sha = (entry.sha ?? "").trim().toLowerCase();
		if (entry.result !== "pass" || !SHA.test(sha)) continue;
		const command = normalize(entry.command);
		const ran = runs.filter((run) => names(command, run));
		if (!ran.length) {
			misses.push({ sha, why: `this session witnessed no run of "${command}"` });
			continue;
		}
		const onSha = ran.flatMap((run) => run.heads.filter((h) => h.sha.startsWith(sha)).map((head) => ({ run, head })));
		if (!onSha.length) {
			const seen = [...new Set(ran.flatMap((r) => r.heads.map((h) => h.sha.slice(0, 12))))];
			misses.push({ sha, why: `this session ran "${command}" on ${seen.join(", ")}, not on ${sha}` });
			continue;
		}
		let hit = false;
		for (const { run, head } of onSha) {
			if (add(run, head)) hit = true;
		}
		if (!hit) {
			const want = parts ? `the anchor's command ${parts.map((p) => `"${p}"`).join(" or ")}` : "a command of the anchor, which names none";
			misses.push({ sha, why: `"${command}" does not match ${want} as a plain check or a declared fail-fast batch` });
		}
	}
	return {
		parts,
		/** Full shas of the commits every command part was witnessed on. */
		tested: parts ? [...covered].filter(([, set]) => set.size === parts.length).map(([sha]) => sha) : [],
		misses,
		/** The witnessed runs that tested `sha`, a full sha: their commands, checkouts and sessions. */
		used: (sha: string) => used.get(sha) ?? [],
		/** The first witness covering each part, by call id, not another execution. */
		source: (sha: string, index: number) => covered.get(sha)?.get(index),
		/** The command parts no witnessed run covers on `sha`, a full sha. */
		missing: (sha: string) => (parts ?? []).filter((_, k) => !covered.get(sha)?.has(k)),
	};
}

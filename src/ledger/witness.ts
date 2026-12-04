/**
 * A `todo/witness` entry records a successful bash or monitor check on this session's branch. Its checks can cover an anchor
 * directly on the bound head or corroborate an evidence entry. This module reads the entries and compares commands, not git.
 */

import { sid } from "../state/store.ts";
import type { Evidence } from "../tool/types.ts";
import type { NamespaceValidator } from "./contract.ts";

export const WITNESS_ENTRY_TYPE = "todo/witness";

/** A bound branch's head, read right after the run finished. */
export interface WitnessHead {
	repo: string;
	ref: string;
	sha: string;
}

/** One `bash` run of this session that exited 0 on a clean checkout of a bound branch's head, which did not move while it ran. */
export interface Witness {
	v: 1;
	/** The session that ran it; a copy of the entry in another session (a fork) does not count there. */
	session: string;
	toolCallId: string;
	/** The command as the tool ran it. */
	command: string;
	/** ISO 8601 time the run was recorded. */
	at: string;
	/** The checkout the command ran in: the session's cwd, or the directory of its leading `cd`. */
	checkout?: string;
	/** The head the checkout had before and after the run, once per open bound todo's branch whose head it was. */
	heads: WitnessHead[];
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

function isWitness(data: unknown): data is Witness {
	return (
		record(data) && data.v === 1 && typeof data.session === "string" && typeof data.toolCallId === "string" && typeof data.command === "string" && typeof data.at === "string" &&
		(data.checkout === undefined || typeof data.checkout === "string") &&
		Array.isArray(data.heads) && data.heads.every((h) => record(h) && typeof h.repo === "string" && typeof h.ref === "string" && typeof h.sha === "string" && FULL_SHA.test(h.sha))
	);
}

/** This session's witnessed runs on the branch pi is on, oldest first. */
export function witnessesOn(ctx: { sessionManager: { getSessionId(): string; getBranch(): Iterable<unknown> } }): Witness[] {
	const session = sid(ctx);
	const runs: Witness[] = [];
	for (const entry of ctx.sessionManager.getBranch()) {
		if (!record(entry) || entry.type !== "custom" || entry.customType !== WITNESS_ENTRY_TYPE) continue;
		if (isWitness(entry.data) && entry.data.session === session) runs.push(entry.data);
	}
	return runs;
}

/** `text` with every run of whitespace made one space. */
export const normalize = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * Whether code span `span` names a command: it is a plain run (parseRun; a leading `cd <dir> &&` is set aside), and after any `NAME=value`
 * assignments its first word is either a path that starts with `./`, `../`, `/` or `~/`, or a lower-case name (letters, digits, `_`, `+`,
 * `-`; no `.` or `/`) followed by at least one argument. A span such as `feat/x`, `package.json`, `metadata.boundBranch`, or one word
 * (`main`, `src`, `true`) names no command.
 */
function namesCommand(span: string): boolean {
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

/**
 * `command` as shell tokens, or `undefined` when it holds what a plain run never needs: an expansion (`$`, a backtick, also inside
 * double quotes) or an unclosed quote. Hints alone may use the known prefix up to that point.
 */
function lex(command: string, mode: "complete" | "hintPrefix" = "complete"): Token[] | undefined {
	const tokens: Token[] = [];
	const stop = () => mode === "hintPrefix" ? tokens : undefined;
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
			if (c === "$" || c === "`") return stop();
			if (c === "'") {
				const close = command.indexOf("'", i + 1);
				if (close < 0) return stop();
				i = close + 1;
			} else if (c === '"') {
				let j = i + 1;
				for (; j < command.length && command[j] !== '"'; j++) {
					if (command[j] === "$" || command[j] === "`") return stop();
					if (command[j] === "\\") j++;
				}
				if (j >= command.length) return stop();
				i = j + 1;
			} else i += c === "\\" ? 2 : 1;
		}
		tokens.push({ word: command.slice(start, i), start, end: i });
	}
	return tokens;
}

const SEGMENT_BOUNDARIES = new Set(["&&", "||", ";", "&", "|", "|&", "(", "\n"]);

/** Unsupported shell forms: hint only for an anchor prefix in command position, never use a partial parse as evidence. */
export function mentionedParts(command: string, parts: readonly string[]): string[] {
	const tokens = lex(command, "hintPrefix") ?? [];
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
 * `command` as one plain command, or `undefined` when it is anything else. One leading `cd <dir> &&` and trailing redirections
 * (`2>&1`, `> log`, `>>log`) are set aside; what remains must be words only: no other operator (`;`, `|`, `&&`, `||`, `&`, `(`, a
 * newline), no expansion, no comment, no group or negation, so no function, alias or trap can stand in for the command.
 */
export function parseRun(command: string): PlainRun | undefined {
	const tokens = lex(command.trim());
	if (!tokens?.length) return undefined;
	let from = 0;
	let cd: string | undefined;
	if (tokens[0].word === "cd" && tokens[1]?.word && tokens[2]?.op === "&&") {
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
	if (!words.length || words.some((t) => !t.word || t.word.startsWith("#") || t.word === "{" || t.word === "}" || t.word === "!")) return undefined;
	const list = words.map((t) => t.word!);
	return { ...(cd === undefined ? {} : { cd }), words: list, core: list.join(" ") };
}

/** `command` as a plain run (parseRun) that asks for no help or version, else `undefined`. */
export function plainRun(command: string): PlainRun | undefined {
	const run = parseRun(command);
	return run && !run.words.some((w) => HELP.has(w)) ? run : undefined;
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

export function checkRun(command: string): CheckRun | undefined {
	const one = plainRun(command);
	if (one) return { cd: one.cd, steps: [one] };
	// Deliberately not a shell interpreter. The batch grammar has no quoting, expansion or operator inside a
	// step. Its sole substitution is the literal, read-only HEAD assertion used before long package checks.
	const segments = command.replace(/^[ \t]+|[ \t\n]+$/g, "").split(/[ \t]*&&[ \t]*/);
	if (segments.length < 2) return undefined;
	const cd = /^cd[ \t]+((?:\/|~\/|\.\.?\/)[\w./+@-]*)$/.exec(segments[0])?.[1];
	if (cd) segments.shift();
	const pin = /^test[ \t]+"\$\(git rev-parse HEAD\)"[ \t]+=[ \t]+([0-9a-f]{40}|[0-9a-f]{64})$/.exec(segments[0] ?? "")?.[1];
	if (pin) segments.shift();
	if (!segments.length || (!pin && segments.length < 2)) return undefined;
	const steps: PlainRun[] = [];
	for (const segment of segments) {
		if (!/^(?:npm|pnpm)(?:[ \t]+[\w@./:+-]+)+$/.test(segment)) return undefined;
		const step = plainRun(segment);
		if (!step) return undefined;
		steps.push(step);
	}
	return { cd, pin, steps };
}

/** All steps must run declared parts of this anchor; unrelated setup is not a check. */
export function matchedParts(run: CheckRun, parts: readonly string[]): number[] {
	const hits = new Set<number>();
	for (const step of run.steps) {
		const matches = parts.flatMap((part, i) => matchesPart(step, part) ? [i] : []);
		if (!matches.length) return [];
		for (const i of matches) hits.add(i);
	}
	return [...hits];
}

/** Whether evidence `command` (normalized) names witnessed `run`: its whole command, or its plain command without the leading cd and redirections. */
const names = (command: string, run: Witness) => normalize(run.command) === command || parseRun(run.command)?.core === command;

/**
 * A commit is tested when witnessed runs cover every anchor part on it. Direct head witnesses need no evidence pointer;
 * for the existing merge exemptions and relocated repositories, a passing entry must still name the run and commit.
 */
export function coverage(evidence: readonly Evidence[], anchor: string | undefined, runs: readonly Witness[], direct?: (head: WitnessHead) => boolean) {
	const parts = anchorParts(anchor);
	const covered = new Map<string, Set<number>>();
	const used = new Map<string, Array<{ command: string; checkout?: string }>>();
	const misses: Array<{ sha: string; why: string }> = [];
	const add = (run: Witness, head: WitnessHead): boolean => {
		const plan = checkRun(run.command);
		const found = plan && parts ? matchedParts(plan, parts) : [];
		if (!found.length) return false;
		const set = covered.get(head.sha) ?? new Set<number>();
		for (const k of found) set.add(k);
		covered.set(head.sha, set);
		const checks = used.get(head.sha) ?? [];
		if (!checks.some((r) => r.command === run.command && r.checkout === run.checkout)) checks.push({ command: run.command, checkout: run.checkout });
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
		/** The witnessed runs that tested `sha`, a full sha: their commands and checkouts. */
		used: (sha: string) => used.get(sha) ?? [],
		/** The command parts no witnessed run covers on `sha`, a full sha. */
		missing: (sha: string) => (parts ?? []).filter((_, k) => !covered.get(sha)?.has(k)),
	};
}

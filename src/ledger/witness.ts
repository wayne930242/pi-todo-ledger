/**
 * Witnessed runs: a todo bound to a branch (head-evidence.ts) completes only on passing evidence that matches a run this session's own
 * `bash` tool finished with exit 0 on the evidence's commit. The ledger records each such run in a `todo/witness` entry on the session
 * branch (witness-recorder.ts); this module reads those entries and matches evidence against them. It reads no git.
 */

import { statSync } from "node:fs";
import { delimiter, join } from "node:path";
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

/** One `bash` run of this session that exited 0 while a bound todo was open. */
export interface Witness {
	v: 1;
	/** The session that ran it; a copy of the entry in another session (a fork) does not count there. */
	session: string;
	toolCallId: string;
	/** The command as the tool ran it. */
	command: string;
	/** ISO 8601 time the run was recorded. */
	at: string;
	/** The head of every open bound todo's branch that could be read. */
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

/** Shell builtins an anchor may start with; other commands are looked up on PATH. */
const BUILTINS = new Set([".", "cd", "set", "source", "export", "exec", "time", "command", "builtin", "eval"]);

function onPath(name: string): boolean {
	return (process.env.PATH ?? "").split(delimiter).some((dir) => {
		if (!dir) return false;
		try {
			const stat = statSync(join(dir, name));
			return stat.isFile() && (stat.mode & 0o111) !== 0;
		} catch {
			return false;
		}
	});
}

/**
 * Whether `text` reads as a shell command: after any `NAME=value` assignments, its first word is a builtin, a path (`./x`, `../x`,
 * `/x`, `~/x`), or a lower-case name of an executable on PATH.
 */
function looksLikeCommand(text: string): boolean {
	const words = text.split(" ");
	let i = 0;
	while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++;
	const first = words[i];
	if (!first) return false;
	if (BUILTINS.has(first) || /^(\.{1,2}|~)?\//.test(first)) return true;
	return /^[a-z0-9_][a-z0-9._+-]*$/.test(first) && onPath(first);
}

/**
 * The command parts of an anchor, whitespace normalized: its code spans that read as commands, or, with no code span, the whole anchor
 * when it reads as one. `undefined` for prose (and no anchor): then any witnessed command may stand as the evidence's.
 */
export function anchorParts(anchor: string | undefined): string[] | undefined {
	if (!anchor?.trim()) return undefined;
	const spans = [...anchor.matchAll(/`([^`]+)`/g)].map((m) => normalize(m[1])).filter(Boolean);
	const whole = normalize(anchor);
	const parts = spans.length ? spans.filter(looksLikeCommand) : looksLikeCommand(whole) ? [whole] : [];
	return parts.length ? [...new Set(parts)] : undefined;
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
 * double quotes) or an unclosed quote.
 */
function lex(command: string): Token[] | undefined {
	const tokens: Token[] = [];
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
			if (c === "$" || c === "`") return undefined;
			if (c === "'") {
				const close = command.indexOf("'", i + 1);
				if (close < 0) return undefined;
				i = close + 1;
			} else if (c === '"') {
				let j = i + 1;
				for (; j < command.length && command[j] !== '"'; j++) {
					if (command[j] === "$" || command[j] === "`") return undefined;
					if (command[j] === "\\") j++;
				}
				if (j >= command.length) return undefined;
				i = j + 1;
			} else i += c === "\\" ? 2 : 1;
		}
		tokens.push({ word: command.slice(start, i), start, end: i });
	}
	return tokens;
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
	const want = parseRun(part);
	return !!run && !!want && run.words.length >= want.words.length && want.words.every((w, k) => run.words[k] === w);
}

/** Whether evidence `command` (normalized) names witnessed `run`: its whole command, or its plain command without the leading cd and redirections. */
const names = (command: string, run: Witness) => normalize(run.command) === command || parseRun(run.command)?.core === command;

/**
 * What a todo's passing evidence tested, judged against this session's witnessed runs. An entry stands for a commit when a witnessed
 * run it names was made on a head that starts with its `sha`, and that run's command runs one of the anchor's command parts alone
 * (runsPart), or, for an anchor without one, is a plain run. A commit is tested when every command part has such a run on it.
 */
export function coverage(evidence: readonly Evidence[], anchor: string | undefined, runs: readonly Witness[]) {
	const parts = anchorParts(anchor);
	const covered = new Map<string, Set<number>>();
	const misses: Array<{ sha: string; why: string }> = [];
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
			const found = parts ? parts.flatMap((part, k) => (runsPart(run.command, part) ? [k] : [])) : plainRun(run.command) ? [0] : [];
			if (!found.length) continue;
			hit = true;
			const set = covered.get(head.sha) ?? new Set<number>();
			for (const k of found) set.add(k);
			covered.set(head.sha, set);
		}
		if (!hit) {
			const want = parts ? `the anchor's command ${parts.map((p) => `"${p}"`).join(" or ")}` : "one command";
			misses.push({ sha, why: `"${command}" does not run ${want} alone: only one leading cd, extra arguments and trailing redirections may come with it` });
		}
	}
	const need = parts?.length ?? 1;
	return {
		parts,
		/** Full shas of the commits every command part was witnessed on. */
		tested: [...covered].filter(([, set]) => set.size === need).map(([sha]) => sha),
		misses,
		/** The command parts no witnessed run covers on `sha`, a full sha. */
		missing: (sha: string) => (parts ?? []).filter((_, k) => !covered.get(sha)?.has(k)),
	};
}

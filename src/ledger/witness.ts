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

/** For each character of `command`, whether the shell reads it outside quotes and unescaped. */
function unquoted(command: string): boolean[] {
	const top: boolean[] = [];
	let quote: "'" | '"' | undefined;
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (quote === "'") {
			top.push(false);
			if (c === "'") quote = undefined;
		} else if (quote === '"') {
			top.push(false);
			if (c === "\\") top.push(false), i++;
			else if (c === '"') quote = undefined;
		} else if (c === "\\") {
			top.push(false, false);
			i++;
		} else if (c === "'" || c === '"') {
			top.push(false);
			quote = c;
		} else top.push(true);
	}
	return top;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Why the exit status of `command` does not show whether `part` passed, or `undefined` when it does. The last unquoted occurrence of
 * `part` is the run judged. Its status is hidden when it runs under `!` or as an `if`/`while`/`until` condition, or when a later `||`,
 * `&`, a pipe (without `set -o pipefail` before it) or a further command after `;` or a newline (without `set -e`) decides the exit status.
 * Redirections and `&&` keep it.
 */
export function exitMasked(command: string, part: string): string | undefined {
	const top = unquoted(command);
	const pattern = new RegExp(normalize(part).split(" ").map(escapeRegExp).join("\\s+"), "g");
	let start = -1;
	let end = -1;
	for (const m of command.matchAll(pattern)) {
		if (top[m.index]) [start, end] = [m.index, m.index + m[0].length];
	}
	if (start < 0) return `${part} appears only inside quotes`;
	const before = command.slice(0, start);
	if (/(^|[;&|(\s])(!|if|elif|while|until)$/.test(before.replace(/\s+$/, ""))) return `${part} runs under ! or as a condition, so its failure does not decide the exit status`;
	const errexit = /\bset\s+(-[a-zA-Z]*e[a-zA-Z]*\b|-o\s+errexit\b)/.test(before);
	const pipefail = /\bpipefail\b/.test(before);
	for (let i = end; i < command.length; i++) {
		if (!top[i]) continue;
		const c = command[i];
		const next = command[i + 1];
		const prev = command[i - 1];
		if (c === "|") {
			if (next === "|") return `|| after ${part} hides its failure, so its exit status is not the command's`;
			if (prev === ">") continue;
			if (!pipefail) return `a pipe after ${part} hands the exit status to the command after it; add set -o pipefail before it, or drop the pipe`;
		} else if (c === "&") {
			if (next === "&") i++;
			else if (prev !== ">" && prev !== "<" && next !== ">") return `& runs ${part} in the background, so its exit status is not the command's`;
		} else if ((c === ";" || c === "\n") && command.slice(i + 1).trim() && !errexit) {
			return `a command after ${part} (after ; or a newline) decides the exit status; chain it with && or add set -e before it`;
		}
	}
	return undefined;
}

/**
 * The commit a passing evidence entry stands for when this session witnessed it, else why not. It counts when a witnessed run's
 * command equals the entry's (whitespace normalized), a head read right after that run starts with the entry's `sha`, and, when the
 * anchor names a command, the run's command contains every command part of the anchor and its exit status is theirs.
 */
export function witnessedCommit(evidence: Evidence, anchor: string | undefined, runs: readonly Witness[]): { sha: string } | { why: string } {
	const sha = (evidence.sha ?? "").trim().toLowerCase();
	if (evidence.result !== "pass" || !SHA.test(sha)) return { why: "it is no passing entry on a commit" };
	const command = normalize(evidence.command);
	const parts = anchorParts(anchor);
	const missing = (parts ?? []).filter((p) => !command.includes(p));
	if (missing.length) {
		const hint = anchor?.includes("`") ? "" : " (an anchor that starts with a command is read whole; if it goes on in prose, put its command in backticks)";
		return { why: `its command "${command}" does not contain the anchor's command ${missing.map((p) => `"${p}"`).join(" and ")}${hint}` };
	}
	const ran = runs.filter((r) => normalize(r.command) === command);
	if (!ran.length) return { why: `this session saw no bash run of "${command}" exit 0` };
	const onSha = ran.flatMap((run) => run.heads.filter((h) => h.sha.startsWith(sha)).map((head) => ({ run, head })));
	if (!onSha.length) {
		const seen = [...new Set(ran.flatMap((r) => r.heads.map((h) => h.sha.slice(0, 12))))];
		return { why: `this session ran "${command}" on ${seen.join(", ")}, not on ${sha}` };
	}
	let masked: string | undefined;
	for (const { run, head } of onSha) {
		masked = parts?.map((p) => exitMasked(run.command, p)).find(Boolean);
		if (!masked) return { sha: head.sha };
	}
	return { why: `in its run of "${command}", ${masked}` };
}

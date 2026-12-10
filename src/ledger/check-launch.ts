/**
 * The check of a todo a launch binds (CONTRACT.md, Event `todo:check`). A launcher such as pi-straw-boss emits `todo:check` on
 * `pi.events` with a reply slot before it opens a pane; this handler fills `out` synchronously: the check's rendered instructions, as the
 * check stands once the launch binds it, or why its commands are refused. It reads no git, spawns nothing and uses no network: it walks
 * up from the launch's checkout to the directory holding `.git` and reads at most `package.json`, a `Makefile` and the paths the
 * commands name (check-repo.ts). The ledger's own launch hook (herdr-owner.ts) puts the same verdict on the launch's result.
 */

import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getState, sessionIds } from "../state/store.ts";
import { sanitizeTerminalText } from "../tool/sanitize.ts";
import type { Task } from "../tool/types.ts";
import { checkOf, isLocked, requirementOf, runnerOutcome, verdictsPassed } from "./check.ts";
import { missingCommands, repoRoot } from "./check-repo.ts";
import type { CheckFacts, Phase } from "./check-status.ts";
import { renderCheckBlock } from "./check-view.ts";
import { boundBranchOf } from "./head-evidence.ts";

export const CHECK_EVENT = "todo:check";

/** The reply a `todo:check` request gets in `out`. */
export type CheckReply =
	| { ok: true; phase: Phase; rendered: string }
	| { ok: true; phase: "none" }
	| { ok: false; refusals: string[]; closest?: Record<string, string> };

/** A `todo:check` request: `item` is the launch's item (uid or `<session8>#<id>`), `cwd` the child's launch checkout. */
export interface CheckRequest {
	v: 1;
	item: string;
	cwd: string;
	resume?: boolean;
	out?: CheckReply;
}

const UID = /^t_[a-z2-7]{10}$/;
const LOCAL = /^([a-f0-9]{8})#([1-9]\d*)$/i;
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** The open or finished todo `item` names in the one list of this process that holds it; `undefined` when none or several do. */
export function findItem(item: string): Task | undefined {
	const local = LOCAL.exec(item);
	if (!local && !UID.test(item)) return undefined;
	const found = sessionIds().flatMap((session) => {
		if (local && session.slice(0, 8).toLowerCase() !== local[1].toLowerCase()) return [];
		const task = getState(session).tasks.find((t) => t.status !== "deleted" && (local ? t.id === Number(local[2]) : t.uid === item));
		return task ? [task] : [];
	});
	return found.length === 1 ? found[0] : undefined;
}

/** Whether the repository root `root` is a linked worktree (its `.git` is a file), whose branch a launch binds the todo to. */
function linkedWorktree(root: string | undefined): boolean {
	if (!root) return false;
	try {
		return statSync(join(root, ".git")).isFile();
	} catch {
		return false;
	}
}

/**
 * The verdict on launching `task` into checkout `cwd`: refusals for commands its repository does not have, else the check's instructions
 * and the phase the launch leaves it in. Without git it cannot see witnessed runs or the branch head, so the phase is `draft` when the
 * launch neither finds nor makes a binding of a pending todo, `locked` while the check has `new` commands, and `armed` otherwise.
 */
export function launchVerdict(task: Task, cwd: string): CheckReply {
	const read = checkOf(task);
	const req = requirementOf(task);
	if (!read || !req) return { ok: true, phase: "none" };
	const dir = resolve(cwd);
	const root = repoRoot(dir);
	const missing = missingCommands(req.commands, dir);
	if (missing.length) {
		const refusals = missing.map((m) =>
			sanitizeTerminalText(`#${task.id} "${task.subject}": "${m.command}" is not in the repository at ${root}: ${m.why}${m.closest ? `; closest: ${m.closest}` : ""}`),
		);
		const closest = Object.fromEntries(missing.flatMap((m) => (m.closest ? [[m.command, m.closest]] : [])));
		return { ok: false, refusals, ...(Object.keys(closest).length ? { closest } : {}) };
	}
	const binding = boundBranchOf(task);
	const binds = !binding && linkedWorktree(root);
	const runner = req.runner ? runnerOutcome(task) ?? null : undefined;
	const phase: Phase = !binding && !binds && !isLocked(task) ? "draft" : req.fresh.length || runner?.outcome === "void" ? "locked" : "armed";
	const facts: CheckFacts = {
		phase,
		...(runner !== undefined ? { runner } : {}),
		...(binding ? { binding } : {}),
		green: req.commands.map(() => false),
		red: req.commands.map(() => false),
		records: verdictsPassed(read.check.verdicts ?? [], read.check.recorded),
	};
	const rendered = renderCheckBlock(task, facts, dir, binds ? dir : undefined);
	return rendered ? { ok: true, phase, rendered } : { ok: true, phase: "none" };
}

/** The reply to `request`, or `undefined` to leave it unanswered (another version). */
function reply(request: Record<string, unknown>): CheckReply | undefined {
	if (request.v !== 1) return undefined;
	if (typeof request.item !== "string" || !request.item.trim()) return { ok: false, refusals: ["todo:check: item must be the launch's item, a uid or <session8>#<id>"] };
	if (typeof request.cwd !== "string" || !request.cwd.trim()) return { ok: false, refusals: ["todo:check: cwd must be the child's launch checkout"] };
	const task = findItem(request.item.trim());
	// An item no list here holds launches as today: the launch hook binds nothing to it either.
	return task ? launchVerdict(task, request.cwd) : { ok: true, phase: "none" };
}

export function registerCheckProbe(pi: ExtensionAPI): void {
	pi.events.on(CHECK_EVENT, (request) => {
		if (!isRecord(request) || request.out !== undefined) return;
		const out = reply(request);
		if (out) request.out = out;
	});
}

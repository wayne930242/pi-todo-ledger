/**
 * Records witnessed runs (witness.ts). When this session calls `bash` while one of its todos is open and bound to a branch, the ledger
 * reads, before the run, the checkout the command runs in: the session's cwd, or the directory of one leading `cd <dir> &&`. The run is a
 * candidate when that checkout has a bound branch's head as its HEAD and no change to tracked files. When the call ends with exit 0 and
 * HEAD has not moved, the ledger appends a `todo/witness` entry naming the command, the checkout and the heads of those bound branches.
 * A session with no open bound todo, and a command that is no plain run, read no git.
 */

import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getState, sid } from "../state/store.ts";
import { sanitizeTerminalText } from "../tool/sanitize.ts";
import { checkoutAt, commitOf, commonDirOf, GitReadError } from "./git-branch.ts";
import { type BoundBranch, boundBranchOf } from "./head-evidence.ts";
import { MAX_WITNESSED_COMMAND, plainRun, WITNESS_ENTRY_TYPE, type Witness, type WitnessHead } from "./witness.ts";

const record = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** A run that may be witnessed, as read before it started. */
interface Capture {
	session: string;
	toolCallId: string;
	command: string;
	/** The checkout the command runs in. */
	dir: string;
	/** Its HEAD before the run. */
	head: string;
	/** The open bound todos' bindings whose branch head is that HEAD. */
	bindings: BoundBranch[];
}

/** The bindings of the session's open bound todos, one per repository and branch. */
function openBindings(session: string): BoundBranch[] {
	const bindings = new Map<string, BoundBranch>();
	for (const task of getState(session).tasks) {
		const binding = task.status === "pending" || task.status === "in_progress" ? boundBranchOf(task) : undefined;
		if (binding) bindings.set(`${binding.repo}\0${binding.ref}`, binding);
	}
	return [...bindings.values()];
}

/** The common git directory of `repo`, or `undefined` when it cannot be read: such a binding cannot match, and its refusal says why. */
async function commonDirOrNone(repo: string): Promise<string | undefined> {
	try {
		return await commonDirOf(repo);
	} catch (error) {
		if (!(error instanceof GitReadError)) throw error;
		return undefined;
	}
}

/**
 * Reads, before a run of `command` in session `session` with cwd `cwd`, whether it may be witnessed: a `Capture`, a reason it may not
 * (`{ note }`, said on the run's result), or `undefined` when the run concerns no bound branch.
 */
async function capture(session: string, cwd: string, toolCallId: string, command: string): Promise<Capture | { note: string } | undefined> {
	if (command.length > MAX_WITNESSED_COMMAND) return undefined;
	const run = plainRun(command);
	if (!run) return undefined;
	const bindings = openBindings(session);
	if (!bindings.length) return undefined;
	const dir = run.cd === undefined ? cwd : resolve(cwd, run.cd.replace(/^~(?=$|\/)/, homedir()));
	try {
		const here = await checkoutAt(dir);
		if (!here) return undefined;
		const mine: BoundBranch[] = [];
		for (const binding of bindings) {
			if ((await commonDirOrNone(binding.repo)) !== here.commonDir) continue;
			if ((await commitOf(dir, `refs/heads/${binding.ref}`)) === here.head) mine.push(binding);
		}
		if (!mine.length) return undefined;
		if (!here.clean) return { note: `not witnessed: ${dir} has uncommitted changes to tracked files, so the run does not test ${here.head}` };
		return { session, toolCallId, command, dir, head: here.head, bindings: mine };
	} catch (error) {
		if (!(error instanceof GitReadError)) throw error;
		return { note: `not witnessed: ${error.message}` };
	}
}

/** The heads a captured run witnessed, read again after it ended, or why none: its HEAD moved, or git gave no answer. */
async function confirm(run: Capture): Promise<WitnessHead[] | { note: string }> {
	try {
		const now = await commitOf(run.dir, "HEAD");
		if (now !== run.head) return { note: `not witnessed: HEAD of ${run.dir} moved from ${run.head} to ${now ?? "nothing"} during the run` };
		const heads: WitnessHead[] = [];
		for (const binding of run.bindings) {
			if ((await commitOf(run.dir, `refs/heads/${binding.ref}`)) === run.head) heads.push({ repo: binding.repo, ref: binding.ref, sha: run.head });
		}
		return heads;
	} catch (error) {
		if (!(error instanceof GitReadError)) throw error;
		return { note: `not witnessed: ${error.message}` };
	}
}

export function registerWitnessRecorder(pi: ExtensionAPI) {
	/** Runs read before they started, by session and tool call id; a call that never ends is dropped at the end of the turn. */
	const pending = new Map<string, Map<string, Capture | { note: string }>>();

	const witness = (run: Capture, heads: WitnessHead[]) => {
		if (!heads.length) return;
		const entry: Witness = { v: 1, session: run.session, toolCallId: run.toolCallId, command: run.command, at: new Date().toISOString(), checkout: run.dir, heads };
		pi.appendEntry(WITNESS_ENTRY_TYPE, entry);
	};

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "bash" || typeof event.input.command !== "string") return;
		const session = sid(ctx);
		const read = await capture(session, ctx.cwd, event.toolCallId, event.input.command);
		if (!read) return;
		const calls = pending.get(session) ?? new Map<string, Capture | { note: string }>();
		calls.set(event.toolCallId, read);
		pending.set(session, calls);
	});
	pi.on("agent_end", (_event, ctx) => {
		pending.delete(sid(ctx));
	});

	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "bash") return;
		const session = sid(ctx);
		const calls = pending.get(session);
		const read = calls?.get(event.toolCallId);
		calls?.delete(event.toolCallId);
		if (!calls?.size) pending.delete(session);
		if (!read || event.isError) return;
		const out = event.structuredContent;
		if (record(out) && out.exit_code !== undefined && out.exit_code !== 0) return;
		const result = "note" in read ? read : await confirm(read);
		if (Array.isArray(result)) return witness(read as Capture, result);
		return {
			content: [...event.content, { type: "text" as const, text: `Todo witness: ${sanitizeTerminalText(result.note)}` }],
			structuredContent: event.structuredContent,
		};
	});
}

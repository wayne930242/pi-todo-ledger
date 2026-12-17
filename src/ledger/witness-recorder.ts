/**
 * Records witnessed runs (witness.ts). When this session calls `bash` while one of its todos is open and bound to a branch, the ledger
 * reads, before the run, the checkout the command runs in: the session's cwd, or the directory of one leading `cd <dir> &&`. The run is a
 * candidate when that checkout has a bound branch's head as its HEAD, no uncommitted change and no untracked file. When the call ends with exit 0 and
 * HEAD has not moved, the ledger appends a `todo/witness` entry naming the command, the checkout and the heads of those bound branches.
 * A session with no open bound anchor matching every check in the call reads no git.
 *
 * A long check runs under pi-loop-monitor's `MonitorCreate` instead. A `MonitorCreate` call of this session is read the same way before it
 * starts (its shell runs in the pi process's directory, or that of its leading `cd`); the `monitor:started` event it causes on `pi.events`
 * names the monitor, and its `monitor:finished` event with status `completed` and exit code 0 records it, once HEAD is seen unmoved.
 * pi-straw-boss's heavy-slot guard rewrites a heavy call's command in place, in its own `tool_call` handler, into one of its wrapper forms
 * (sb-wrapper.ts). The ledger reads the command the agent wrote, in its handler before sb's, and keeps the call's input: a monitor is
 * tied to its call when `monitor:started` names that call's command as it ran, and that command is sb's wrapper of the one the agent
 * wrote. A command the ledger first sees in a wrapper form, written by hand or wrapped before the ledger read it, is not witnessed.
 *
 * A failing run (a non-zero exit code; status `error` for a monitor) of a todo's `check.new` command, run alone, is recorded the same way as
 * a `todo/witness-fail` entry, on any commit checked out in the bound repository: the red run that must come before that command's green.
 */

import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { getState, listGeneration, sid } from "../state/store.ts";
import { sanitizeTerminalText } from "../tool/sanitize.ts";
import { cleanAt, commitOf, commonDirOf, GitReadError, headAt, statusAt } from "./git-branch.ts";
import { commandsOf, requirementOf } from "./check.ts";
import { blockedWrite } from "./finish-call.ts";
import { FINISH, finishMonitor, monitorKey, type MonitorStart, settleMonitors, START } from "./monitor-witness.ts";
import { IN } from "./rotation-journal.ts";
import { unwrapHeavy } from "./sb-wrapper.ts";
import { openParentTask } from "./parent-link.ts";
import { writeRollup } from "./rollup.ts";
import { type BoundBranch, boundBranchOf } from "./head-evidence.ts";
import { type CheckRun, inspectCheckRun, matchSteps, MAX_WITNESSED_COMMAND, mentionedParts, parseRun, WITNESS_ENTRY_TYPE, WITNESS_FAIL_ENTRY_TYPE, type Witness, type WitnessHead } from "./witness.ts";

const record = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** A run that may be witnessed, as read before it started. */
interface Capture {
	session: string;
	toolCallId: string;
	command: string;
	/** The checkout the command runs in. */
	dir: string;
	/** Its repository and HEAD before the run, and the tasks open when the check started. */
	commonDir: string;
	head: string;
	items: string[];
	/** The open bound todos' bindings whose branch head is that HEAD. */
	bindings: BoundBranch[];
	/**
	 * Bindings in the same repository whose `check.new` command this run runs alone, whatever commit is checked out: a failing run
	 * records on them, to show the command red on a commit before the fix.
	 */
	reds: BoundBranch[];
	/** Set for a `MonitorCreate` call: its run is judged when the monitor finishes. */
	monitor?: true;
	/** The call's input object, which sb's guard may rewrite in place after the ledger read it: what the monitor really runs. */
	input?: { command?: unknown };
	/** The pi-loop-monitor monitor that runs it, once `monitor:started` named it. */
	monitorId?: string;
	waitId?: string;
}

const MONITOR_TOOL = "MonitorCreate";
const WRAPPED_NOTE =
	"not witnessed: the command is in sb's heavy-slot wrapper form, which the ledger witnesses only when it read the command before sb wrapped it; run the command as written and let sb wrap it";

/** Why a run is not witnessed, said on its result. A git read that gave no answer (`once`) is said once per session, not on every run. */
interface Note {
	note: string;
	once?: true;
	/** Command-position hints are delivered once per anchor part, across tools in this session. */
	mentions?: string[];
}

interface OpenAnchor {
	item?: string;
	binding: BoundBranch;
	parts: string[];
	/** The parts written for this todo (`check.new`), which a failing run may show red. */
	fresh: string[];
}

/**
 * The open bound todos whose check a run of this session may show: its own, and the parent item a child was launched on (read from the
 * parent's session file), whose check its witnessed runs show for the parent (Boss decision 7).
 */
function openAnchors(session: string): OpenAnchor[] {
	const state = getState(session);
	const parent = openParentTask(state.parent);
	return [...state.tasks, ...(parent ? [parent] : [])].flatMap((task) => {
		const binding = task.status === "pending" || task.status === "in_progress" ? boundBranchOf(task) : undefined;
		const parts = binding && commandsOf(task);
		if (!binding || !parts) return [];
		const req = requirementOf(task);
		return [{ item: task.uid, binding, parts, fresh: req ? req.fresh.map((i) => req.commands[i]) : [] }];
	});
}

/** The bindings whose `new` command a one-step run runs. */
function freshBindings(anchors: OpenAnchor[], run: CheckRun): BoundBranch[] {
	if (run.steps.length !== 1) return [];
	return anchors.filter(({ fresh }) => fresh.length && "hits" in matchSteps(run, fresh)).map(({ binding }) => binding);
}

const commandWord = (words: string[]) => words.find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));

/** Read each matching binding once; on a near miss, name the step where the last possible anchor stopped matching. */
function openBindings(anchors: OpenAnchor[], run: CheckRun): BoundBranch[] | Note | undefined {
	const bindings = new Map<string, BoundBranch>();
	let missedStep = -1;
	let expected: string[] = [];
	for (const { binding, parts } of anchors) {
		const match = matchSteps(run, parts);
		if ("hits" in match) bindings.set(`${binding.repo}\0${binding.ref}`, binding);
		else if (match.missedStep >= missedStep) {
			if (match.missedStep > missedStep) expected = [];
			missedStep = match.missedStep;
			expected.push(...parts);
		}
	}
	if (bindings.size) return [...bindings.values()];
	const runners = new Set(run.steps.map((step) => commandWord(step.words)));
	const near = [...new Set(expected)].filter((part) => runners.has(commandWord(parseRun(part)!.words)));
	if (!near.length) return undefined;
	const where = missedStep ? " that also matches the preceding steps" : "";
	const examples = near.slice(0, 3).map((p) => JSON.stringify(p)).join(" or ");
	const advice = run.steps.length > 1 ? " Run setup in a separate call." : "";
	return { note: `not witnessed: step ${JSON.stringify(run.steps[missedStep].core)} is not part of any open bound todo's anchor${where}. Declared checks include ${examples}.${advice}` };
}

/** Common git directories of bound repositories read so far, by `repo` path: a path's repository does not change under it. */
const commonDirs = new Map<string, string>();

/** The common git directory of `repo`, or `undefined` when it cannot be read: such a binding cannot match, and its refusal says why. */
async function commonDirOrNone(repo: string): Promise<string | undefined> {
	const known = commonDirs.get(repo);
	if (known) return known;
	try {
		const dir = await commonDirOf(repo);
		if (dir) commonDirs.set(repo, dir);
		return dir;
	} catch (error) {
		if (!(error instanceof GitReadError)) throw error;
		return undefined;
	}
}

/**
 * Reads, before a run of `command` in session `session` with cwd `cwd`, whether it may be witnessed: a `Capture`, a reason it may not
 * (`{ note }`, said on the run's result), or `undefined` when the run concerns no bound branch.
 */
async function capture(session: string, cwd: string, toolCallId: string, command: string): Promise<Capture | Note | undefined> {
	if (command.length > MAX_WITNESSED_COMMAND) return undefined;
	const anchors = openAnchors(session);
	if (!anchors.length) return undefined;
	const run = inspectCheckRun(command);
	if ("why" in run) {
		const mentions = mentionedParts(command, anchors.flatMap(({ parts }) => parts));
		return mentions.length ? { mentions, note: `not witnessed: ${run.why}.` } : undefined;
	}
	const bindings = openBindings(anchors, run);
	if (!Array.isArray(bindings)) return bindings;
	const fresh = freshBindings(anchors, run);
	const dir = run.cd === undefined ? cwd : resolve(cwd, run.cd.replace(/^~(?=$|\/)/, homedir()));
	try {
		const here = await headAt(dir);
		if (!here) return undefined;
		if (run.pin && run.pin !== here.head) return { note: `not witnessed: pin ${run.pin} does not equal HEAD ${here.head} of ${dir}` };
		// The bindings first, read in parallel; `git status`, the costly read, only for a checkout of a bound branch's head.
		const matched = await Promise.all(
			bindings.map(async (binding) =>
				(await commonDirOrNone(binding.repo)) === here.commonDir && (await commitOf(dir, `refs/heads/${binding.ref}`)) === here.head ? binding : undefined,
			),
		);
		const mine = matched.filter((b): b is BoundBranch => !!b);
		// A `new` command may show red on any commit of the repository; whether it counts is judged at completion.
		const sameRepo = await Promise.all(fresh.map(async (binding) => ((await commonDirOrNone(binding.repo)) === here.commonDir ? binding : undefined)));
		const reds = sameRepo.filter((b): b is BoundBranch => !!b);
		if (!mine.length && !reds.length) return undefined;
		if (!(await cleanAt(dir))) return { note: `not witnessed: ${dir} has uncommitted changes or untracked files, so the run does not test ${here.head}` };
		const items = anchors.flatMap(({ item, parts }) => item && "hits" in matchSteps(run, parts) ? [item] : []);
		return { session, toolCallId, command, dir, commonDir: here.commonDir, head: here.head, items, bindings: mine, reds };
	} catch (error) {
		if (!(error instanceof GitReadError)) throw error;
		return { note: `not witnessed: ${error.message}`, once: true };
	}
}

/** The heads a captured run witnessed, read again after it ended, or why none: its HEAD moved, a tracked file changed, or git gave no answer. */
async function confirm(run: Capture): Promise<WitnessHead[] | Note> {
	try {
		const unchanged = await unchangedAt(run);
		if (unchanged) return unchanged;
		const still = await Promise.all(run.bindings.map(async (b) => (await commitOf(run.dir, `refs/heads/${b.ref}`)) === run.head));
		return run.bindings.filter((_, k) => still[k]).map((b) => ({ repo: b.repo, ref: b.ref, sha: run.head }));
	} catch (error) {
		if (!(error instanceof GitReadError)) throw error;
		return { note: `not witnessed: ${error.message}`, once: true };
	}
}

/** Why a captured run's checkout no longer shows what it tested: HEAD moved, or a tracked file changed. Throws a `GitReadError`. */
async function unchangedAt(run: Capture): Promise<Note | undefined> {
	const now = await commitOf(run.dir, "HEAD");
	if (now !== run.head) return { note: `not witnessed: HEAD of ${run.dir} moved from ${run.head} to ${now ?? "nothing"} during the run` };
	// The checkout was clean when the run started, so an untracked path now is the run's own output (a coverage report); any other
	// line is a change to what it tested.
	const changed = (await statusAt(run.dir))?.filter((line) => !line.startsWith("?? ")) ?? ["(git status gave no listing)"];
	if (changed.length) return { note: `not witnessed: ${run.dir} changed while it ran (${changed.slice(0, 3).join(", ")}), so the run may not have tested ${run.head}` };
	return undefined;
}

/** The heads a captured failing run of a `new` command showed red on, or why none. */
async function confirmRed(run: Capture): Promise<WitnessHead[] | Note> {
	if (!run.reds.length) return [];
	try {
		return (await unchangedAt(run)) ?? run.reds.map((b) => ({ repo: b.repo, ref: b.ref, sha: run.head }));
	} catch (error) {
		if (!(error instanceof GitReadError)) throw error;
		return { note: `not witnessed: ${error.message}`, once: true };
	}
}

async function confirmMonitor(run: MonitorStart, red: boolean) {
	try {
		// A reused checkout path can point to a different clone at the same sha.
		if (await commonDirOf(run.dir) !== run.commonDir) return [];
		const heads = await (red ? confirmRed(run) : confirm(run));
		return Array.isArray(heads) ? heads : [];
	} catch (e) {
		if (e instanceof GitReadError) return [];
		throw e;
	}
}

export function registerWitnessRecorder(pi: ExtensionAPI) {
	/** Runs read before they started, by session and tool call id; a call that never ends is dropped at the end of the turn. */
	const pending = new Map<string, Map<string, Capture | Note>>();

	/** Record `run` on `heads`: a pass as `todo/witness`, a failure (its exit code) as `todo/witness-fail`. */
	const witness = (run: Capture, heads: WitnessHead[], exitCode = 0) => {
		if (!heads.length || blockedWrite(run.session)) return;
		const entry: Witness = {
			v: 1, session: run.session, toolCallId: run.toolCallId, ...(run.monitorId === undefined ? {} : { monitorId: run.monitorId }),
			command: run.command, at: new Date().toISOString(), checkout: run.dir, heads, ...(exitCode ? { exitCode } : {}),
		};
		pi.appendEntry(exitCode ? WITNESS_FAIL_ENTRY_TYPE : WITNESS_ENTRY_TYPE, entry);
		// A child's rollup follows its witnessed runs too.
		return writeRollup(run.session);
	};
	const exitOf = (code: unknown) => (typeof code === "number" && Number.isSafeInteger(code) && code > 0 ? code : undefined);

	/** One-time diagnostics already delivered, by session. */
	const said = new Map<string, Set<string>>();
	const say = (session: string, event: ToolResultEvent, why: Note) => {
		if (!why.once && !why.mentions) return note(event, why.note);
		const seen = said.get(session) ?? new Set<string>();
		said.set(session, seen);
		if (why.mentions) {
			const fresh = why.mentions.filter((part) => !seen.has(`part:${part}`));
			if (!fresh.length) return undefined;
			for (const part of fresh) seen.add(`part:${part}`);
			return note(event, `${why.note} Anchor: ${fresh.join(", ")}.`);
		}
		if (seen.has(why.note)) return undefined;
		seen.add(why.note);
		return note(event, why.note);
	};

	/** Display ids alone never leave this runtime. A stable run is recovered from its original journal instead. */
	const monitors = new Map<string, Capture>();
	let active: ExtensionContext["sessionManager"] | undefined;
	const checking = new Set<string>();
	const context = (sm: ExtensionContext["sessionManager"]) => ({
		sm, pi, current: () => sm === active && !!listGeneration(sm.getSessionId()) && !blockedWrite(sm.getSessionId()),
	});
	const settle = async (sm: ExtensionContext["sessionManager"], only?: string) => {
		const ctx = context(sm);
		try {
			await settleMonitors(ctx, checking, confirmMonitor, only);
			if (only && ctx.current()) await writeRollup(sm.getSessionId());
		} catch (e) { console.warn("[pi-todo-ledger] cannot verify monitor completion", e); }
	};
	const resume = () => {
		if (active?.getSessionFile?.() && active.getBranch().some(e => e.type === "custom" && (e.customType === IN || e.customType === FINISH))) void settle(active);
	};
	pi.on("session_start", (_, ctx) => { active = ctx.sessionManager; });
	pi.on("resources_discover", resume);

	pi.on("tool_call", async (event, ctx) => {
		if ((event.toolName !== "bash" && event.toolName !== MONITOR_TOOL) || typeof event.input.command !== "string") return;
		const session = sid(ctx);
		// A monitor's shell runs in the pi process's directory, not the session's.
		const cwd = event.toolName === MONITOR_TOOL ? process.cwd() : ctx.cwd;
		// A command in sb's wrapper form was written so by hand, or wrapped before this handler ran: nothing tells the two apart.
		const read = unwrapHeavy(event.input.command) !== event.input.command
			? openAnchors(session).length ? { note: WRAPPED_NOTE } : undefined
			: await capture(session, cwd, event.toolCallId, event.input.command);
		if (!read) return;
		if (event.toolName === MONITOR_TOOL && !("note" in read)) {
			read.monitor = true;
			read.input = event.input;
		}
		const calls = pending.get(session) ?? new Map<string, Capture | Note>();
		calls.set(event.toolCallId, read);
		pending.set(session, calls);
	});
	pi.on("agent_end", (_event, ctx) => {
		pending.delete(sid(ctx));
	});
	pi.on("session_shutdown", (_event, ctx) => {
		active = undefined;
		try {
			const session = sid(ctx);
			pending.delete(session);
			said.delete(session);
			for (const [id, run] of monitors) if (run.session === session) monitors.delete(id);
		} catch { /* a stale context: its session is gone with it */ }
	});

	// pi-loop-monitor emits `monitor:started` inside the MonitorCreate call that starts it, after that call's tool_call: the one call
	// of this session pending on the same command is the one that started it.
	// The event names the command the monitor runs: the one the agent wrote, or sb's wrapper of it, written into that call's input.
	pi.events.on("monitor:started", (raw) => {
		if (!record(raw) || typeof raw.monitorId !== "string" || typeof raw.command !== "string") return;
		const ran = raw.command;
		const owns = (read: Capture) => ran === read.command || (ran === read.input?.command && unwrapHeavy(ran) === read.command);
		const candidates: Array<{ calls: Map<string, Capture | Note>; toolCallId: string; read: Capture }> = [];
		for (const calls of pending.values()) {
			for (const [toolCallId, read] of calls) {
				if (!("note" in read) && read.monitor && owns(read)) candidates.push({ calls, toolCallId, read });
			}
		}
		// The event names no call: with two calls pending on the same command, either could own the monitor, so neither is witnessed.
		if (candidates.length > 1) {
			const why: Note = { note: `not witnessed: two MonitorCreate calls ran the same command at once (${ran}), so the ledger cannot tell their monitors apart`, once: true };
			for (const { calls, toolCallId } of candidates) calls.set(toolCallId, why);
			return;
		}
		const [only] = candidates;
		if (!only) return;
		only.calls.delete(only.toolCallId);
		const run = only.read;
		if (blockedWrite(run.session)) return;
		run.monitorId = raw.monitorId;
		const file = active?.getSessionFile?.();
		if (monitorKey(raw.waitId) && file && active?.getSessionId() === run.session) {
			const { session, toolCallId, command, dir, commonDir, head, bindings, reds, items } = run;
			const start: MonitorStart = { v: 1, session, file, toolCallId, monitorId: raw.monitorId, waitId: raw.waitId,
				command, dir, commonDir, head, bindings, reds, items };
			pi.appendEntry(START, structuredClone(start));
			return;
		}
		if (raw.waitId !== undefined && !monitorKey(raw.waitId)) return;
		run.waitId = raw.waitId;
		monitors.set(raw.monitorId, run);
	});
	pi.events.on("monitor:finished", async (raw) => {
		if (!record(raw) || typeof raw.monitorId !== "string") return;
		const run = monitors.get(raw.monitorId);
		if (!run || run.waitId !== raw.waitId) {
			if (!active || !monitorKey(raw.waitId)) return;
			try {
				const id = finishMonitor(context(active), raw);
				if (id) await settle(active, id);
			} catch (e) { console.warn("[pi-todo-ledger] cannot record monitor completion", e); }
			return;
		}
		monitors.delete(raw.monitorId);
		const failed = raw.status === "error" ? exitOf(raw.exitCode) : undefined;
		if (failed) {
			const heads = await confirmRed(run);
			if (!Array.isArray(heads) || listGeneration(run.session) === undefined) return;
			try {
				await witness(run, heads, failed);
			} catch { /* a stale extension context: the session was replaced */ }
			return;
		}
		if (raw.status !== "completed" || raw.exitCode !== 0) return;
		const heads = await confirm(run);
		// A session shut down meanwhile has no list to record on.
		if (!Array.isArray(heads) || listGeneration(run.session) === undefined) return;
		try {
			await witness(run, heads);
		} catch { /* a stale extension context: the session was replaced */ }
	});

	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "bash" && event.toolName !== MONITOR_TOOL) return;
		const session = sid(ctx);
		const calls = pending.get(session);
		const read = calls?.get(event.toolCallId);
		calls?.delete(event.toolCallId);
		if (!calls?.size) pending.delete(session);
		if (event.toolName === MONITOR_TOOL) {
			// A monitor is judged when it finishes; its start only reports why it cannot be witnessed.
			return read && "note" in read ? say(session, event, read) : undefined;
		}
		if (!read) return;
		const out = event.structuredContent;
		const failed = event.isError && record(out) ? exitOf(out.exit_code) : undefined;
		if (failed) {
			// A failing run counts only as the red run of a `new` command, run alone.
			if ("note" in read || !read.reds.length) return;
			const red = await confirmRed(read);
			if (Array.isArray(red)) {
				await witness(read, red, failed);
				return;
			}
			return say(session, event, red);
		}
		if (event.isError) return;
		if (record(out) && out.exit_code !== undefined && out.exit_code !== 0) return;
		const result = "note" in read ? read : await confirm(read);
		if (Array.isArray(result)) {
			await witness(read as Capture, result);
			return;
		}
		return say(session, event, result);
	});
	return resume;
}

/** `event`'s result with a line saying why its run is not witnessed. */
function note(event: ToolResultEvent, why: string) {
	return {
		content: [...event.content, { type: "text" as const, text: `Todo witness: ${sanitizeTerminalText(why)}` }],
		structuredContent: event.structuredContent,
	};
}

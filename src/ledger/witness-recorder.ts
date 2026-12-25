/**
 * Records witnessed runs (witness.ts). When this session calls `bash` while one of its todos is open and bound to a branch, the ledger
 * reads, before the run, the checkout the command runs in: the session's cwd, or the directory of one leading `cd <dir> &&`. The run is a
 * candidate when that checkout has a bound branch's head as its HEAD, no uncommitted change and no untracked file. When the call ends with exit 0 and
 * HEAD has not moved, the ledger appends a `todo/witness` entry naming the command, the checkout and the heads of those bound branches.
 * A session with no open bound anchor matching every check in the call reads no git, but for an unbound todo's `new` command (below).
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
 * A todo not bound yet has its `new` command's failing run recorded too, on the branch checked out there: a main often writes the test and
 * the fix first, and the launch that binds the todo comes later. Whether the run counts is judged once the todo is bound.
 */

import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { getState, listGeneration, sid } from "../state/store.ts";
import { sanitizeTerminalText } from "../tool/sanitize.ts";
import { branchAt, cleanAt, commitOf, commonDirOf, GitReadError, headAt, onlyOn, pathIdentity, statusAt } from "./git-branch.ts";
import { ATTEMPT_EVENT, type AttemptEvent } from "./contract.ts";
import { launchedFiles } from "./launch-record.ts";
import { type Certificate, IMPACT, IMPACT_STOP, impactRequest, impactsOn, type LedgerContext, partKey } from "./impact.ts";
import { certify, exactDirectory, sourceCandidate } from "./impact-capture.ts";
import { plainHistory } from "./impact-git.ts";
import { commandsOf, requirementOf } from "./check.ts";
import { blockedWrite } from "./finish-call.ts";
import { FINISH, finishMonitor, monitorKey, type MonitorStart, settleMonitors, START } from "./monitor-witness.ts";
import { IN } from "./rotation-journal.ts";
import { unwrapHeavy } from "./sb-wrapper.ts";
import { openParentTask } from "./parent-link.ts";
import { writeRollup } from "./rollup.ts";
import { type BoundBranch, boundBranchOf } from "./head-evidence.ts";
import {
	ATTEMPT_ENTRY_TYPE, type AttemptRef, type CheckRun, inspectCheckRun, matchedParts, matchSteps, MAX_WITNESSED_COMMAND, mentionedParts, parseRun,
	positiveExit, type Unwitnessed, verificationAttemptsOn, WITNESS_ENTRY_TYPE, WITNESS_FAIL_ENTRY_TYPE, type Witness, type WitnessHead,
} from "./witness.ts";

const record = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** Only a full match against a declared check is an attempt. A diagnostic hint alone is not. */
interface Attempt extends AttemptRef {
	command: string;
	checkout: Capture | Note | undefined;
	matches: OpenAnchor[];
	/** The uids of every open todo the run serves, bound or not. */
	uids: string[];
	core: string;
	impact?: Certificate;
	sourceCandidate?: boolean;
	invalidates: string[];
	/** The monitor input object, which sb's guard may rewrite in place after the ledger read it. */
	monitor?: { command?: unknown };
	monitorId?: string;
	waitId?: string;
}

/** Checkout facts for a run that may be witnessed, as read before it started. */
interface Capture {
	/** The checkout the command runs in. */
	dir: string;
	/** Its repository and HEAD before the run, and the tasks open when the check started. */
	commonDir: string;
	head: string;
	/** The open bound todos' bindings whose branch head is that HEAD. */
	bindings: BoundBranch[];
	/**
	 * Bindings in the same repository whose `check.new` command this run runs alone, whatever commit is checked out: a failing run
	 * records on them, to show the command red on a commit before the fix. For an unbound todo, the branch checked out there.
	 */
	reds: BoundBranch[];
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
	uid?: string;
	parentFile?: string;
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
		return [{ uid: task.uid, parentFile: task === parent ? state.parent?.session : undefined, binding, parts, fresh: req ? req.fresh.map((i) => req.commands[i]) : [] }];
	});
}

/** The `new` commands of the open todos no launch has bound yet, the parent item among them. */
function unboundFresh(session: string): Array<{ uid?: string; part: string }> {
	const { tasks, parent } = getState(session);
	return [...tasks, openParentTask(parent)].flatMap((task) => {
		const req = task && (task.status === "pending" || task.status === "in_progress") && !boundBranchOf(task) ? requirementOf(task) : undefined;
		return req?.fresh.map((i) => ({ uid: task!.uid, part: req.commands[i] })) ?? [];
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

/** Decide what the call runs separately from whether its checkout can prove anything. */
async function declared(ctx: LedgerContext, session: string, cwd: string, toolCallId: string, command: string): Promise<Attempt | Note | undefined> {
	if (command.length > MAX_WITNESSED_COMMAND) return undefined;
	const anchors = openAnchors(session);
	const unbound = unboundFresh(session);
	if (!anchors.length && !unbound.length) return undefined;
	const run = inspectCheckRun(command);
	if ("why" in run) {
		const mentions = mentionedParts(command, anchors.flatMap(({ parts }) => parts));
		return mentions.length ? { mentions, note: `not witnessed: ${run.why}.` } : undefined;
	}
	const request = impactRequest(run);
	const core = run.steps.map(s => s.core).join(" && ");
	if (request) {
		if (!anchors.length) return undefined;
		const reject = (why: string) => ({ note: `not witnessed: impact proof refused: ${why}` });
		if (typeof request === "string") return reject(`${request}; use npm run <script> -- before --base`);
		const targets = anchors.filter(a => a.binding.start && request.parts.every(p => a.parts.includes(p)));
		if (!targets.length) return reject("list exact parts of a launch-bound check");
		if (!exactDirectory(command, run)) return reject("run at the root or use an unquoted absolute cd path");
		const checkout = await capture(cwd, run, targets.map(t => t.binding), []);
		if (!checkout || "note" in checkout) return checkout ?? reject("not on the bound head");
		const matched = targets.filter(t => checkout.bindings.includes(t.binding));
		const impact = await certify(ctx, request, matched, checkout.dir, checkout.head);
		if (typeof impact === "string") return reject(impact);
		checkout.bindings = [matched.find(t => t.uid === impact.item)!.binding];
		return { session, toolCallId, command, checkout, core, matches: [], uids: [], impact, invalidates: impact.parts.map(partKey) };
	}
	const bindings = openBindings(anchors, run);
	const early = run.steps.length === 1 ? unbound.filter(({ part }) => matchedParts(run, [part]).length) : [];
	if (!Array.isArray(bindings) && !early.length) return bindings;
	const checkout = await capture(cwd, run, Array.isArray(bindings) ? bindings : [], freshBindings(anchors, run), early.length > 0);
	const matches: OpenAnchor[] = [];
	const keys = new Set<string>(early.map(({ part }) => partKey(part)));
	for (const anchor of anchors) {
		const match = matchSteps(run, anchor.parts);
		if (!("hits" in match)) continue;
		matches.push(anchor);
		for (const i of match.hits) keys.add(partKey(anchor.parts[i]));
	}
	const candidate = !!checkout && !("note" in checkout) && exactDirectory(command, run) && await sourceCandidate(checkout.dir, checkout.head, checkout.bindings);
	return { session, toolCallId, command, checkout, matches, uids: uidsOf([...matches, ...early]), core, invalidates: [...keys], sourceCandidate: candidate };
}

const uidsOf = (todos: Array<{ uid?: string }>) => [...new Set(todos.flatMap(({ uid }) => uid ?? []))];

async function capture(cwd: string, run: CheckRun, bindings: BoundBranch[], fresh: BoundBranch[], unbound = false): Promise<Capture | Note | undefined> {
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
		// An unbound todo may later be bound to the branch checked out here, under the shared git directory a launch records.
		const ref = unbound ? await branchAt(dir) : undefined;
		if (ref && !reds.some((b) => b.ref === ref)) reds.push({ repo: here.commonDir, ref });
		if (!mine.length && !reds.length) return undefined;
		if (!(await cleanAt(dir))) return { note: `not witnessed: ${dir} has uncommitted changes or untracked files, so the run does not test ${here.head}` };
		return { dir, commonDir: here.commonDir, head: here.head, bindings: mine, reds };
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
		return (await unchangedAt(run)) ?? (await Promise.all(run.reds.map(async (b) =>
			({ repo: b.repo, ref: b.ref, sha: run.head, ...((await onlyOn(run.dir, b.ref, run.head)) ? { unshared: true as const } : {}) }))));
	} catch (error) {
		if (!(error instanceof GitReadError)) throw error;
		return { note: `not witnessed: ${error.message}`, once: true };
	}
}

async function confirmMonitor(run: MonitorStart, red: boolean) {
	try {
		// A reused checkout path can point to a different clone at the same sha.
		if (await commonDirOf(run.dir) !== run.commonDir) return { heads: [] };
		const heads = await (red ? confirmRed(run) : confirm(run));
		if (!Array.isArray(heads) || !heads.length) return { heads: [] };
		const intact = !red && (run.impact || run.sourceCandidate) && await plainHistory(run.dir, run.head).catch(() => false);
		if (run.impact && !intact) return { heads: [] };
		return { heads, ...(run.sourceCandidate && intact ? { impactSource: true as const } : {}) };
	} catch (e) {
		if (e instanceof GitReadError) return { heads: [] };
		throw e;
	}
}

const identity = ({ session, toolCallId, monitorId }: Attempt) => ({
	v: 1 as const, session, toolCallId, ...(monitorId === undefined ? {} : { monitorId }), at: new Date().toISOString(),
});

export function registerWitnessRecorder(pi: ExtensionAPI) {
	const pending = new Map<string, Map<string, Attempt | Note>>();
	// Seed lazily from the session branch, then reserve each declared call once, including while its git reads settle.
	const seenCalls = new Map<string, Set<string>>();
	const unproved = (run: Attempt, result: Unwitnessed) => {
		if (blockedWrite(run.session)) return;
		pi.appendEntry(run.impact ? IMPACT_STOP : ATTEMPT_ENTRY_TYPE, { ...identity(run), tool: run.monitor ? MONITOR_TOOL : "bash", ...result, invalidates: run.invalidates });
	};

	/** Each terminal call writes exactly one fact. Only the existing witness types can ever count as proof. */
	const finish = async (run: Attempt, status: unknown, code: unknown): Promise<Note | undefined> => {
		const { checkout } = run;
		const passed = status === "completed" && code === 0;
		const failed = status === "error" && positiveExit(code);
		let why = checkout && "note" in checkout ? checkout : undefined;
		if (checkout && !("note" in checkout) && (passed || failed)) {
			const heads = await (failed ? confirmRed(checkout) : confirm(checkout));
			const intact = passed && (run.impact || run.sourceCandidate) && await plainHistory(checkout.dir, checkout.head).catch(() => false);
			if (blockedWrite(run.session) || listGeneration(run.session) === undefined || !seenCalls.get(run.session)?.has(run.toolCallId)) return;
			if (!Array.isArray(heads)) why = heads;
			else if (heads.length && run.impact && !intact) why = { note: "not witnessed: analyzer history changed" };
			else if (heads.length) {
				const entry: Witness = {
					...identity(run), command: run.command, checkout: checkout.dir, heads, ...(failed ? { exitCode: code, uids: run.uids } : {}),
					...(run.sourceCandidate && intact ? { impactSource: true } : {}),
				};
				if (run.impact) pi.appendEntry(IMPACT, { ...entry, ...run.impact });
				else pi.appendEntry(failed ? WITNESS_FAIL_ENTRY_TYPE : WITNESS_ENTRY_TYPE, entry);
				await writeRollup(run.session);
				return;
			}
		}
		if (failed) unproved(run, { outcome: "failed", exitCode: code });
		else if (passed) unproved(run, { outcome: "unverified" });
		else unproved(run, { outcome: status === "stopped" || status === "cancelled" ? "cancelled" : "unknown" });
		// Only an unbound todo's red can count, so there is nothing to explain about its pass.
		return failed || run.impact || run.matches.length ? why : undefined;
	};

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
	const monitors = new Map<string, Attempt | null>();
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
			: await declared(ctx, session, cwd, event.toolCallId, event.input.command);
		if (!read || !session || !event.toolCallId || blockedWrite(session)) return;
		const calls = pending.get(session) ?? new Map<string, Attempt | Note>();
		if (calls.has(event.toolCallId)) return;
		if (!("note" in read)) {
			let seen = seenCalls.get(session);
			if (!seen) {
				seen = new Set([...verificationAttemptsOn(ctx), ...impactsOn(ctx)].filter(r => r.session === session).map(r => r.toolCallId));
				for (const row of ctx.sessionManager.getBranch()) {
					if (row.type === "custom" && row.customType === START && record(row.data) && row.data.session === session && typeof row.data.toolCallId === "string") seen.add(row.data.toolCallId);
				}
			}
			if (seen.has(event.toolCallId)) return;
			seen.add(event.toolCallId);
			seenCalls.set(session, seen);
			if (event.toolName === MONITOR_TOOL) read.monitor = event.input;
		}
		calls.set(event.toolCallId, read);
		pending.set(session, calls);
		if ("note" in read || !read.checkout || "note" in read.checkout) return;
		const { bindings, dir, head } = read.checkout;
		const serves: AttemptEvent["serves"] = [];
		for (const { uid, binding, parentFile } of read.matches) {
			if (!uid || !bindings.some(b => b.ref === binding.ref && b.repo === binding.repo)) continue;
			serves.push(parentFile ? { uid, own: false, parentFile } : { uid, own: true, children: launchedFiles(ctx, uid) });
		}
		if (!serves.length) return;
		const sessionFile = ctx.sessionManager.getSessionFile?.();
		pi.events.emit(ATTEMPT_EVENT, {
			v: 1, session, ...(sessionFile ? { sessionFile } : {}), toolCallId: read.toolCallId, tool: read.monitor ? MONITOR_TOOL : "bash",
			command: read.command, core: read.core, checkout: pathIdentity(dir), head, serves,
		} satisfies AttemptEvent);
	});
	// Blocked preflights have no tool_result. Retire them before a sibling emits monitor:started.
	pi.on("tool_execution_end", (event, ctx) => {
		if (event.toolName !== "bash" && event.toolName !== MONITOR_TOOL) return;
		const session = sid(ctx), calls = pending.get(session);
		const read = calls?.get(event.toolCallId);
		if (!read || !calls) return;
		calls.delete(event.toolCallId);
		if (!calls.size) pending.delete(session);
		if (!("note" in read)) unproved(read, { outcome: "unknown" });
	});
	const interrupted = (session: string) => {
		const calls = pending.get(session);
		pending.delete(session);
		for (const run of calls?.values() ?? []) if (!("note" in run)) unproved(run, { outcome: "unknown" });
	};
	pi.on("agent_end", (_event, ctx) => interrupted(sid(ctx)));
	pi.on("session_shutdown", (_event, ctx) => {
		active = undefined;
		try {
			const session = sid(ctx);
			seenCalls.delete(session);
			said.delete(session);
			interrupted(session);
			for (const [id, run] of monitors) if (run?.session === session) {
				monitors.set(id, null);
				unproved(run, { outcome: "unknown" });
			}
		} catch { /* a stale context: its session is gone with it */ }
	});

	// pi-loop-monitor emits `monitor:started` inside the MonitorCreate call that starts it, after that call's tool_call: the one call
	// of this session pending on the same command is the one that started it.
	// The event names the command the monitor runs: the one the agent wrote, or sb's wrapper of it, written into that call's input.
	pi.events.on("monitor:started", (raw) => {
		if (!record(raw) || typeof raw.monitorId !== "string" || typeof raw.command !== "string") return;
		if (!raw.monitorId || monitors.has(raw.monitorId) || (raw.waitId !== undefined && !monitorKey(raw.waitId))) return;
		const ran = raw.command;
		const owns = (read: Attempt) => ran === read.command || (ran === read.monitor?.command && unwrapHeavy(ran) === read.command);
		const candidates: Array<{ calls: Map<string, Attempt | Note>; toolCallId: string; read: Attempt }> = [];
		for (const calls of pending.values()) {
			for (const [toolCallId, read] of calls) {
				if (!("note" in read) && read.monitor && owns(read)) candidates.push({ calls, toolCallId, read });
			}
		}
		// The event names no call: with two calls pending on the same command, either could own the monitor, so neither is witnessed.
		if (candidates.length > 1) {
			monitors.set(raw.monitorId, null);
			const why: Note = { note: `not witnessed: two MonitorCreate calls ran the same command at once (${ran}), so the ledger cannot tell their monitors apart`, once: true };
			for (const { calls, toolCallId, read } of candidates) {
				calls.set(toolCallId, why);
				unproved(read, { outcome: "unknown" });
			}
			return;
		}
		const [only] = candidates;
		if (!only) return;
		const run = only.read;
		const { checkout, session, toolCallId, command } = run;
		if (checkout && "note" in checkout) only.calls.set(toolCallId, checkout);
		else only.calls.delete(toolCallId);
		if (blockedWrite(session)) return;
		run.monitorId = raw.monitorId;
		run.waitId = raw.waitId;
		const file = active?.getSessionFile?.();
		if (run.waitId && file && active?.getSessionId() === session && checkout && !("note" in checkout)) {
			const items = run.impact ? [run.impact.item] : run.uids;
			const start: MonitorStart = { v: 1, session, file, toolCallId, monitorId: raw.monitorId, waitId: run.waitId,
				command, ...checkout, items, invalidates: run.invalidates, ...(run.impact && { impact: run.impact }),
				...(run.sourceCandidate && { sourceCandidate: true }) };
			pi.appendEntry(START, structuredClone(start));
			monitors.set(raw.monitorId, null);
			return;
		}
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
		monitors.set(raw.monitorId, null);
		try {
			await finish(run, raw.status, raw.reason === undefined ? raw.exitCode : undefined);
		} catch { /* a stale extension context: the session was replaced */ }
	});

	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "bash" && event.toolName !== MONITOR_TOOL) return;
		const session = sid(ctx);
		const calls = pending.get(session);
		const read = calls?.get(event.toolCallId);
		if (!read || (!("note" in read) && !!read.monitor !== (event.toolName === MONITOR_TOOL))) return;
		calls?.delete(event.toolCallId);
		if (!calls?.size) pending.delete(session);
		if ("note" in read) return event.isError ? undefined : say(session, event, read);
		// A started monitor has already left `pending`. No matching start means no attributable result.
		const rewritten = typeof event.input?.command !== "string" || unwrapHeavy(event.input.command) !== read.command;
		if (rewritten) read.sourceCandidate = false;
		const status = read.monitor || (read.impact && rewritten) ? undefined : event.isError === true ? "error" : event.isError === false ? "completed" : undefined;
		const out = event.structuredContent;
		const why = await finish(read, status, record(out) ? out.exit_code : undefined);
		return why ? say(session, event, why) : undefined;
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

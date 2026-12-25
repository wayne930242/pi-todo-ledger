/** A live monitor belongs to the session that called MonitorCreate. Its terminal event and the git check of that
 * event can arrive in later sessions. Join the three records only along the authenticated journal chain. */
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { waitKind } from "../state/wait-mark.ts";
import { boundBranchError, type BoundBranch } from "./head-evidence.ts";
import { ancestry, record, type Row, rows, syncFile } from "./rotation-journal.ts";
import { type Certificate, IMPACT, IMPACT_STOP, impactFacts } from "./impact.ts";
import { ATTEMPT_ENTRY_TYPE, isWitness, type Witness, type WitnessHead, WITNESS_ENTRY_TYPE, WITNESS_FAIL_ENTRY_TYPE } from "./witness.ts";

export const START = "todo/monitor-start";
export const FINISH = "todo/monitor-finish";
const DISCARD = "todo/monitor-discard";
export const monitorKey = (value: unknown): value is string => typeof value === "string" && value.startsWith("monitor:") && waitKind(value) === "tracked";

export interface MonitorStart {
	v: 1;
	session: string;
	file: string;
	toolCallId: string;
	monitorId: string;
	waitId: string;
	command: string;
	dir: string;
	commonDir: string;
	head: string;
	bindings: BoundBranch[];
	reds: BoundBranch[];
	items: string[];
	/** Only the original preflight can attest a source or authorize analysis. */
	sourceCandidate?: true;
	impact?: Certificate;
	invalidates?: string[];
}
interface Owner { session: string; file: string; branch: Row[] }
interface Run {
	launch: Row;
	start: MonitorStart;
	/** An exit of zero is green, a positive exit may be red. Other terminals close the run without proof. */
	finish?: { row: Row; exit: number | null; cancelled: boolean };
	result?: Row;
}

function isStart(data: Record<string, unknown>, owner: Owner): data is Record<string, unknown> & MonitorStart {
	const bindings = (v: unknown) => Array.isArray(v) && v.every(b => !boundBranchError(b));
	return data.v === 1 && data.session === owner.session && data.file === owner.file && monitorKey(data.waitId) &&
		typeof data.monitorId === "string" && !!data.monitorId && typeof data.toolCallId === "string" && !!data.toolCallId &&
		typeof data.command === "string" && typeof data.dir === "string" && isAbsolute(data.dir) &&
		typeof data.commonDir === "string" && isAbsolute(data.commonDir) && typeof data.head === "string" && /^[a-f0-9]{40,64}$/.test(data.head) &&
		bindings(data.bindings) && bindings(data.reds) && Array.isArray(data.items) && data.items.every(x => typeof x === "string");
}

function unproved(start: MonitorStart, { exit, cancelled }: NonNullable<Run["finish"]>) {
	return { tool: "MonitorCreate", ...(start.invalidates && { invalidates: start.invalidates }),
		...(exit === null ? { outcome: cancelled ? "cancelled" : "unknown" } : exit ? { outcome: "failed", exitCode: exit } : { outcome: "unverified" }) };
}

function outcome(row: Row, start: MonitorStart, finish: NonNullable<Run["finish"]>) {
	const { exit } = finish;
	if (row.customType === DISCARD) return !start.invalidates && exit !== null; // Legacy terminal.
	const data = row.data;
	if (row.customType === (start.impact ? IMPACT_STOP : ATTEMPT_ENTRY_TYPE)) {
		if (!record(data) || typeof data.at !== "string") return false;
		const { v, session, observer, toolCallId, monitorId, waitId, at, ...result } = data;
		return isDeepStrictEqual(result, unproved(start, finish));
	}
	if (exit === null || !isWitness(data) || data.command !== start.command || data.checkout !== start.dir || (data.exitCode ?? 0) !== exit) return false;
	if (start.impact) {
		if (exit || row.customType !== IMPACT) return false;
		const [fact] = impactFacts(start.session, [row]);
		if (!fact || "analysis" in fact) return false;
		const { base, parts, start: bindingStart, declared, item } = fact;
		if (!isDeepStrictEqual({ base, parts, start: bindingStart, declared, item }, start.impact)) return false;
	} else if (row.customType !== (exit ? WITNESS_FAIL_ENTRY_TYPE : WITNESS_ENTRY_TYPE) ||
		(data.impactSource && (!start.sourceCandidate || exit))) return false;
	const bindings = exit ? start.reds : start.bindings;
	return !!data.heads.length && data.heads.every(h => h.sha === start.head && bindings.some(b => b.repo === h.repo && b.ref === h.ref));
}

/** Also identify the only rows that a late monitor may add between the controller's claim and final receipt. */
export function monitorHistory(owners: Owner[]) {
	const runs = new Map<string, Run>(), accepted = new Set<Row>();
	for (const owner of owners) for (const row of owner.branch) {
		const data = row.data;
		if (!record(data) || data.v !== 1 || !monitorKey(data.waitId)) continue;
		if (row.customType === START) {
			if (isStart(data, owner) && !runs.has(data.waitId)) runs.set(data.waitId, { start: data, launch: row });
			continue;
		}
		const run = runs.get(data.waitId);
		if (!run || run.result || data.observer !== owner.session || data.session !== run.start.session ||
			data.toolCallId !== run.start.toolCallId || data.monitorId !== run.start.monitorId) continue;
		if (row.customType === FINISH && !run.finish) {
			const exit = data.exit;
			if (exit !== null && !(typeof exit === "number" && Number.isSafeInteger(exit) && exit >= 0)) continue;
			run.finish = { row, exit, cancelled: data.cancelled === true };
		} else if (run.finish && outcome(row, run.start, run.finish)) run.result = row;
		else continue;
		accepted.add(row);
	}
	return { runs, accepted };
}

type Manager = ExtensionContext["sessionManager"];
interface Reader {
	getSessionId(): string;
	getBranch(): Iterable<unknown>;
	getSessionFile?(): string | undefined;
	getHeader?(): { id: string; parentSession?: string } | null;
}
function history(sm: Reader) {
	const file = sm.getSessionFile?.(), session = sm.getSessionId();
	const header = sm.getHeader?.();
	if (!file || header?.id !== session) return;
	const branch = rows(sm.getBranch());
	const local = { session, file, branch };
	let prior: Owner[];
	try { prior = ancestry(session, file, branch).reverse(); }
	catch { return monitorHistory([local]).runs; } // Only this session's own fresh checks can still count.
	if (prior.length && header.parentSession !== prior.at(-1)?.file) return;
	return monitorHistory([...prior, local]).runs;
}

/** A successor accounts only for results written here and tied to an authenticated start and terminal. */
export function observedResults(sm: Reader): Set<string> {
	const ids = new Set<string>();
	for (const { result } of history(sm)?.values() ?? []) {
		if (result && record(result.data) && result.data.observer === sm.getSessionId()) ids.add(result.id);
	}
	return ids;
}

interface Context { sm: Manager; pi: ExtensionAPI; current(): boolean }
const identity = (sm: Manager, { waitId, monitorId, session, toolCallId }: MonitorStart) =>
	({ v: 1 as const, waitId, monitorId, session, toolCallId, observer: sm.getSessionId() });

/** Commit the terminal event before the first await. A duplicate, a reused display id or a stopped monitor cannot
 * replace this decision. Replay can finish a pending git read, never launch another command. */
export function finishMonitor(ctx: Context, event: Record<string, unknown>) {
	if (!monitorKey(event.waitId) || !ctx.current()) return;
	const run = history(ctx.sm)?.get(event.waitId);
	if (!run || run.finish || event.monitorId !== run.start.monitorId) return;
	if (event.status !== "completed" && event.status !== "error" && event.status !== "stopped") return;
	const code = event.reason === undefined ? event.exitCode : undefined;
	const exit = event.status === "completed" && code === 0 ? 0 :
		event.status === "error" && typeof code === "number" && Number.isSafeInteger(code) && code > 0 ? code : null;
	ctx.pi.appendEntry(FINISH, { ...identity(ctx.sm, run.start), exit, ...(event.status === "stopped" && { cancelled: true }) });
	syncFile(ctx.sm.getSessionFile()!);
	return event.waitId;
}

type Confirm = (run: MonitorStart, red: boolean) => Promise<{ heads: WitnessHead[]; impactSource?: true }>;
export async function settleMonitors(ctx: Context, checking: Set<string>, confirm: Confirm, only?: string) {
	if (!ctx.current()) return;
	const runs = history(ctx.sm);
	if (!runs) return;
	for (const [id, run] of runs) {
		if ((only && only !== id) || !run.finish || run.result || checking.has(id)) continue;
		checking.add(id);
		try {
			const { start, finish: { exit } } = run;
			const verified = exit === null || (exit && !start.reds.length) ? undefined : await confirm(start, exit !== 0);
			if (!ctx.current()) return;
			const now = history(ctx.sm)?.get(id);
			if (!now || now.result || !isDeepStrictEqual(now.launch, run.launch) || !isDeepStrictEqual(now.finish, run.finish)) continue;
			const key = { ...identity(ctx.sm, start), at: new Date().toISOString() };
			if (!verified?.heads.length) {
				ctx.pi.appendEntry(start.impact ? IMPACT_STOP : ATTEMPT_ENTRY_TYPE, { ...key, ...unproved(start, run.finish) });
			} else {
				const witness: Witness = { ...key, command: start.command, checkout: start.dir, ...verified, ...(exit ? { exitCode: exit, uids: start.items } : {}) };
				if (start.impact) ctx.pi.appendEntry(IMPACT, { ...witness, ...start.impact });
				else ctx.pi.appendEntry(exit ? WITNESS_FAIL_ENTRY_TYPE : WITNESS_ENTRY_TYPE, witness);
			}
			syncFile(ctx.sm.getSessionFile()!);
		} finally { checking.delete(id); }
	}
}

/** A live monitor belongs to the session that called MonitorCreate. Its terminal event and the git check of that
 * event can arrive in later sessions. Join the three records only along the authenticated journal chain. */
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { waitKind } from "../state/wait-mark.ts";
import { boundBranchError, type BoundBranch } from "./head-evidence.ts";
import { ancestry, record, type Row, rows, syncFile } from "./rotation-journal.ts";
import { isWitness, type Witness, type WitnessHead, WITNESS_ENTRY_TYPE, WITNESS_FAIL_ENTRY_TYPE } from "./witness.ts";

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
}
interface Owner { session: string; file: string; branch: Row[] }
interface Run {
	launch: Row;
	start: MonitorStart;
	/** An exit of zero is green, a positive exit may be red. Other terminals close the run without proof. */
	finish?: { row: Row; exit: number | null };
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

function outcome(row: Row, start: MonitorStart, exit: number) {
	if (row.customType === DISCARD) return true;
	const data = row.data;
	if (row.customType !== (exit ? WITNESS_FAIL_ENTRY_TYPE : WITNESS_ENTRY_TYPE) || !isWitness(data) ||
		data.command !== start.command || data.checkout !== start.dir || (data.exitCode ?? 0) !== exit) return false;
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
			run.finish = { row, exit };
		} else if (run.finish && run.finish.exit !== null && outcome(row, run.start, run.finish.exit)) run.result = row;
		else continue;
		accepted.add(row);
	}
	return { runs, accepted };
}

type Manager = ExtensionContext["sessionManager"];
function history(sm: Manager) {
	const file = sm.getSessionFile?.(), session = sm.getSessionId();
	if (!file || sm.getHeader()?.id !== session) return;
	const branch = rows(sm.getBranch());
	const local = { session, file, branch };
	let prior: Owner[];
	try { prior = ancestry(session, file, branch).reverse(); }
	catch { return monitorHistory([local]).runs; } // Only this session's own fresh checks can still count.
	if (prior.length && sm.getHeader()?.parentSession !== prior.at(-1)?.file) return;
	return monitorHistory([...prior, local]).runs;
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
	ctx.pi.appendEntry(FINISH, { ...identity(ctx.sm, run.start), exit });
	syncFile(ctx.sm.getSessionFile()!);
	return event.waitId;
}

type Confirm = (run: MonitorStart, red: boolean) => Promise<WitnessHead[]>;
export async function settleMonitors(ctx: Context, checking: Set<string>, confirm: Confirm, only?: string) {
	if (!ctx.current()) return;
	const runs = history(ctx.sm);
	if (!runs) return;
	for (const [id, run] of runs) {
		if ((only && only !== id) || !run.finish || run.finish.exit === null || run.result || checking.has(id)) continue;
		checking.add(id);
		try {
			const { start, finish: { exit } } = run;
			const heads = await confirm(start, exit !== 0);
			if (!ctx.current()) return;
			const now = history(ctx.sm)?.get(id);
			if (!now || now.result || !isDeepStrictEqual(now.launch, run.launch) || !isDeepStrictEqual(now.finish, run.finish)) continue;
			const key = identity(ctx.sm, start);
			if (!heads.length) ctx.pi.appendEntry(DISCARD, key);
			else {
				const witness: Witness = { ...key, command: start.command, at: new Date().toISOString(), checkout: start.dir, heads, ...(exit ? { exitCode: exit } : {}) };
				ctx.pi.appendEntry(exit ? WITNESS_FAIL_ENTRY_TYPE : WITNESS_ENTRY_TYPE, witness);
			}
			syncFile(ctx.sm.getSessionFile()!);
		} finally { checking.delete(id); }
	}
}

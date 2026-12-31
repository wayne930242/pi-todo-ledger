import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { SessionManager, type ExtensionAPI, type ExtensionCommandContext, type ExtensionUIContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Compile } from "typebox/compile";
import { replayLedger } from "../src/ledger/delta.ts";
import { isSnapshotV1, TODO_V1_SCHEMA } from "../src/ledger/schema.ts";
import { handOver as handOver_, heldBy, type Outcome, reopen as reopen_, settle as settle_, type SettleReply, type TodoReply } from "../src/state/handover.ts";
import { withSessionLock } from "../src/state/session-lock.ts";
import type { TaskState } from "../src/state/state.ts";
import { getState } from "../src/state/store.ts";
import { registerTodosCommand, setActiveRenderSession } from "../src/todo.ts";
import { TodoOverlay } from "../src/todo-overlay.ts";
import { waitKind } from "../src/state/wait-mark.ts";
import { TodoParamsSchema, type Task } from "../src/tool/types.ts";
import { renderTodoResult } from "../src/view/format.ts";
import { type Harness, load, snapshots, text } from "./harness.ts";
import { loadMove } from "./move-harness.ts";

const dir = mkdtempSync(join(tmpdir(), "todo-handover-"));
const env = ["PI_CODING_AGENT_DIR", "XDG_CONFIG_HOME", "LC_ALL"] as const;
const saved = Object.fromEntries(env.map(k => [k, process.env[k]]));
before(() => { process.env.PI_CODING_AGENT_DIR = dir; process.env.XDG_CONFIG_HOME = dir; process.env.LC_ALL = "C"; });
after(() => {
	for (const k of env) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
	rmSync(dir, { recursive: true, force: true });
});

const A = `car:${"a1b2c3d".padEnd(40, "0")}`, B = `car:${"b1b2c3d".padEnd(40, "0")}`;
const at = (minute: number) => `2026-12-23T10:${String(minute).padStart(2, "0")}:00.000Z`;
interface Reply { ok: boolean; changed?: boolean; code?: string; refusal?: string; movedTo?: string; id?: number; uid?: string; status?: string;
	unsettled?: string[]; cleared?: Array<{ id: number; uid?: string; waitsOn?: string; until?: string }>; released?: Array<{ id: number; uid?: string }> }

const tasks = (h: Harness) => snapshots([...h.ctx.sessionManager.getBranch()]).at(-1)!.tasks as unknown as Task[];
const writes = (h: Harness) => snapshots([...h.ctx.sessionManager.getBranch()]).length;
const uid = (h: Harness, id = 1) => tasks(h)[id - 1].uid!;
const itemOf = (h: Harness, fields: Record<string, unknown>) => ("item" in fields ? fields.item : uid(h));
function emit(h: Harness, event: string, fields: Record<string, unknown>): Promise<Reply> {
	const req: Record<string, unknown> = { v: 1, sessionId: h.sessionId, ...fields };
	h.emit(event, req);
	assert.ok(req.out instanceof Promise, `${event} must claim out synchronously`);
	return req.out as Promise<Reply>;
}
const handOver = (h: Harness, fields: Record<string, unknown> = {}) =>
	emit(h, "todo:hand-over", { to: A, receipt: "notice 12: received", line: "train 1224ha, car a1b2c3d", at: at(1), ...fields, item: itemOf(h, fields) });
const reopen = (h: Harness, fields: Record<string, unknown> = {}) =>
	emit(h, "todo:reopen", { link: A, reason: "gate red: api", at: at(5), ...fields, item: itemOf(h, fields) });
const settle = (h: Harness, fields: Record<string, unknown> = {}) =>
	emit(h, "todo:settle", { link: A, line: "landed 1.68.0 @ 9f9f9f9", at: at(9), ...fields });
const followUp = (h: Harness, fields: Record<string, unknown> = {}) =>
	emit(h, "todo:follow-up", { link: A, subject: "After car a1b2c3d", lines: ["check ws01 runs 1.68.0", "close MP-1"], ...fields });

async function start(specs: object[] = [{ subject: "Ship it" }], options: Parameters<typeof load>[0] = {}) {
	const h = load(options);
	await h.fire("session_start");
	const made = await h.call({ action: "create", tasks: specs });
	assert.ok(!text(made).startsWith("Error"), text(made));
	return h;
}
/** A write that changed nothing leaves no entry and no event. */
async function unchanged(h: Harness, run: () => Promise<Reply>, code?: string) {
	const was = writes(h), events = h.events("todo:changed").length;
	const reply = await run();
	assert.equal(writes(h), was, "no entry");
	assert.equal(h.events("todo:changed").length, events, "no event");
	if (code) {
		assert.equal(reply.ok, false);
		assert.equal(reply.code, code, reply.refusal ?? "");
		assert.ok(reply.refusal);
	} else assert.deepEqual([reply.ok, reply.changed], [true, false], reply.refusal ?? "");
	return reply;
}

test("received: a todo completes as handed over, with its check unjudged, no pass claimed and its wait ended", async () => {
	const h = await start([{ subject: "Ship it", waitsOn: "review", check: { commands: ["npm test"], verdicts: [{ kind: "review", text: "P0/P1 = 0" }] } }]);
	// A close guard and a namespace gate would both ask for the check.
	h.emit("todo:guard", { v: 1, id: "close", check: () => "show the check first" });
	h.emit("todo:namespace", { v: 1, ns: "waitsOn", validate: () => "merge first" });
	const before = tasks(h)[0];
	const events = h.events("todo:changed").length;
	const reply = await handOver(h, { to: A.toUpperCase().replace("CAR", "car") });
	assert.deepEqual(reply, { ok: true, changed: true, id: 1, uid: before.uid, status: "completed", unsettled: [A], released: [] });
	const { metadata: _wait, ...rest } = before;
	assert.deepEqual(tasks(h)[0], { ...rest, status: "completed",
		handedOver: { to: A, receipt: "notice 12: received", line: "train 1224ha, car a1b2c3d", at: at(1) } });
	assert.equal(tasks(h)[0].evidence, undefined);
	assert.equal(tasks(h)[0].check!.recorded, undefined);
	assert.ok(isSnapshotV1(snapshots(h.branch).at(-1)));
	assert.deepEqual(getState(h.sessionId).tasks, tasks(h));
	assert.equal(h.events("todo:changed").length, events + 1);
	const event = h.events("todo:changed").at(-1) as { tasks: Task[]; phases: Record<string, string> };
	assert.equal(event.tasks[0].handedOver!.to, A);
	assert.deepEqual(Object.keys(event.phases), [before.uid], "the event names the touched todo");
});

test("a handed-over bound todo owes the ledger nothing more, though its branch cannot even be read", async () => {
	const h = await start([{ subject: "Ship it", check: { verdicts: [{ kind: "review", text: "ok" }] }, metadata: { boundBranch: { repo: "/nowhere/at/all", ref: "feat/x" } } }]);
	assert.match(text(await h.call({ action: "update", id: 1, status: "completed" })), /cannot complete/);
	assert.equal((await handOver(h)).changed, true);
	const q = { v: 1, session: h.sessionId, items: [uid(h)], fresh: true, out: undefined as Promise<{ items: Record<string, { completable: boolean; missing: object; reason?: string }> }> | undefined };
	h.emit("todo:phase", q);
	const report = (await q.out!).items[uid(h)];
	assert.equal(report.completable, true);
	assert.deepEqual(report.missing, { commands: [], red: [], verdicts: [] });
	assert.equal(report.reason, undefined);
});

test("the same receipt twice changes nothing; a later one replaces the record, an earlier one is stale", async () => {
	const h = await start();
	await handOver(h);
	await unchanged(h, () => handOver(h));
	await unchanged(h, () => handOver(h, { to: "car:a1b2c3d", line: "other words" }));
	assert.equal((await handOver(h, { to: B, line: "train 1224hb, car b1b2c3d", at: at(3) })).changed, true);
	assert.equal(tasks(h)[0].handedOver!.to, B);
	await unchanged(h, () => handOver(h), "stale");
});

test("returned: exactly that todo reopens in progress with the reason, and a repeat changes nothing", async () => {
	const h = await start([{ subject: "Ship it" }, { subject: "Other" }]);
	await handOver(h);
	await handOver(h, { item: uid(h, 2), to: B });
	const other = tasks(h)[1];
	const reply = await reopen(h);
	assert.deepEqual(reply, { ok: true, changed: true, id: 1, uid: uid(h), status: "in_progress" });
	const [task, second] = tasks(h);
	assert.equal(task.status, "in_progress");
	assert.equal(task.handedOver, undefined);
	assert.deepEqual(task.returned, [{ link: A, reason: "gate red: api", at: at(5) }]);
	assert.deepEqual(second, other);
	await unchanged(h, () => reopen(h));
	assert.match(text(await h.call({ action: "list" })), /\[in_progress\] #1 .*returned.*gate red: api/);
	assert.match(text(await h.call({ action: "get", id: 1 })), /returned: car:a1b2c3d0+ gate red: api \(2026-12-23T10:05/);
});

test("after a return, the time alone tells a late receipt from a new trip, whatever car it names", async () => {
	const h = await start();
	await handOver(h);
	await reopen(h);
	await unchanged(h, () => handOver(h), "stale");
	await unchanged(h, () => handOver(h, { to: `${B} car:a1b2c3d`, at: at(4) }), "stale");
	await unchanged(h, () => handOver(h, { to: B, at: at(2) }), "stale");
	assert.equal((await handOver(h, { to: B, at: at(6) })).changed, true);
	await reopen(h, { link: B, at: at(6) });
	// The same head sent again starts a new trip.
	assert.equal((await handOver(h, { at: at(7) })).changed, true);
	assert.equal((await unchanged(h, () => reopen(h))).status, "completed");
	assert.equal(tasks(h)[0].returned!.length, 2);
	assert.equal((await reopen(h, { at: at(8) })).changed, true);
});

test("several cars of one todo: any of them returned reopens it", async () => {
	const h = await start();
	assert.equal((await handOver(h, { to: `${A}  ${B}` })).changed, true);
	assert.equal(tasks(h)[0].handedOver!.to, `${A} ${B}`);
	assert.equal((await reopen(h, { link: "car:b1b2c3d" })).status, "in_progress");
});

test("a return before its receipt is kept: the todo is at work, not waiting, and the late receipt is stale", async () => {
	const h = await start([{ subject: "Ship it", waitsOn: A }]);
	assert.deepEqual(await reopen(h), { ok: true, changed: true, id: 1, uid: uid(h), status: "in_progress" });
	const { metadata, returned } = tasks(h)[0];
	assert.deepEqual([metadata, returned], [undefined, [{ link: A, reason: "gate red: api", at: at(5) }]]);
	await unchanged(h, () => reopen(h));
	await unchanged(h, () => handOver(h), "stale");
	assert.match(text(await h.call({ action: "list" })), /\[in_progress\] #1 .*returned: gate red: api/);
});

test("clocks: a return at the instant of the receipt comes after it, and a time ahead of this machine can be asked again", async () => {
	const h = await start([{ subject: "Ship it" }, { subject: "Other" }]);
	await handOver(h);
	assert.equal((await reopen(h, { at: at(1) })).status, "in_progress");
	const other = { item: uid(h, 2), at: at(1) };
	await reopen(h, other);
	await unchanged(h, () => handOver(h, other), "stale");
	const ahead = new Date(Date.now() + 6 * 60_000).toISOString(), near = new Date(Date.now() + 4 * 60_000).toISOString();
	for (const ask of [handOver, reopen, settle]) await unchanged(h, () => ask(h, { at: ahead }), "blocked");
	assert.equal((await handOver(h, { at: near })).changed, true);
});

test("two cars of one todo that both come back leave two reasons", async () => {
	const h = await start();
	await handOver(h, { to: `${A} ${B}` });
	await reopen(h);
	assert.equal((await reopen(h, { link: B, reason: "conflict in api.ts", at: at(6) })).status, "in_progress");
	assert.deepEqual(tasks(h)[0].returned!.map(r => r.reason), ["gate red: api", "conflict in api.ts"]);
});

test("a return dated before the current hand-over is kept, and the todo stays handed over", async () => {
	const h = await start();
	await handOver(h, { to: B, at: at(3) });
	for (const old of [{ link: A, at: at(1) }, { link: B, at: at(2) }]) {
		assert.deepEqual(await reopen(h, old), { ok: true, changed: true, id: 1, uid: uid(h), status: "completed" });
		assert.equal(tasks(h)[0].handedOver!.to, B);
	}
	await reopen(h, { link: B, at: at(6) });
	// The receipt of the first car was on its way all along.
	await unchanged(h, () => handOver(h, { at: at(1) }), "stale");
});

test("a second car joins the todo: its return reopens it, whichever receipt is late or repeated", async () => {
	const first = { at: at(1) }, both = { to: `${A} ${B}`, at: at(2) }, back = { link: B, at: at(3) };
	type Step = (h: Awaited<ReturnType<typeof start>>) => Promise<unknown>;
	const one: Step = h => handOver(h, first), two: Step = h => handOver(h, both), returned: Step = h => reopen(h, back);
	for (const steps of [[one, two, returned, one], [one, returned, two], [two, returned, one], [returned, one, two]]) {
		const h = await start();
		for (const step of steps) await step(h);
		assert.deepEqual([tasks(h)[0].status, tasks(h)[0].handedOver], ["in_progress", undefined]);
	}
});

test("a todo completed on its own or deleted is neither handed over nor reopened", async () => {
	const h = await start([{ subject: "Done" }, { subject: "Gone" }]);
	await h.call({ action: "update", id: 1, status: "completed" });
	const [done, gone] = tasks(h).map(t => t.uid);
	await h.call({ action: "delete", id: 2 });
	await unchanged(h, () => reopen(h, { item: done }), "closed");
	await unchanged(h, () => handOver(h, { item: done }), "closed");
	for (const item of [gone, "t_aaaaaaaaaa"]) {
		await unchanged(h, () => handOver(h, { item }), "unknown");
		await unchanged(h, () => reopen(h, { item }), "unknown");
	}
});

test("a local id names no todo: after a clear it would name another one", async () => {
	const h = await start(undefined, { sessionId: "01a2a126-2056-766d-956e-8fc236181b7a" });
	await h.call({ action: "clear" });
	await h.call({ action: "create", subject: "Unrelated new work" });
	await unchanged(h, () => handOver(h, { item: "01a2a126#1" }), "unknown");
	await unchanged(h, () => reopen(h, { item: "01a2a126#1" }), "unknown");
});

test("the todo tool can neither set a hand-over nor undo one", async () => {
	const mark = { to: A, receipt: "r", line: "l", at: at(1) };
	const forged = { handedOver: mark, outcome: "handed-over", source: A, returned: [{ link: A, reason: "x", at: at(1) }], settled: [{ link: A, line: "x", at: at(1) }] };
	const h = await start([{ subject: "One of a batch" }, { subject: "Free" }]);
	for (const params of [
		{ action: "create", tasks: [{ subject: "One of a batch", ...forged }, { subject: "Free" }] },
		{ action: "create", subject: "Marked", ...forged },
		{ action: "update", id: 1, status: "completed", ...forged, metadata: { handedOver: mark } },
	]) {
		const result = await h.call(params);
		assert.equal(result.isError, true);
		for (const key of Object.keys(forged)) assert.ok(text(result).includes(key), text(result));
	}
	assert.equal(writes(h), 1);
	assert.deepEqual(tasks(h).map(t => t.status), ["pending", "pending"]);
	for (const task of tasks(h)) for (const key of ["handedOver", "returned", "settled", "source", "outcome"]) assert.ok(!(key in task), key);
	assert.ok(!text(await h.call({ action: "list" })).includes("handed over"));
	assert.ok(!/hand|settle/i.test(Object.keys(TodoParamsSchema.properties).join()));
	await handOver(h, { item: uid(h, 2) });
	assert.match(text(await h.call({ action: "update", id: 2, status: "in_progress" })), /illegal transition completed → in_progress/);
	const undo = await h.call({ action: "update", id: 2, owner: "me", handedOver: null });
	assert.match(text(undo), /^Error: .*handedOver/);
	assert.equal(tasks(h)[1].owner, undefined);
	assert.equal(tasks(h)[1].handedOver!.to, A);
});

test("an open todo that carries the field completes as an ordinary todo, and no import or move brings such a todo in", async () => {
	const handedOver = { to: A, receipt: "r", line: "train 9, car a", at: at(1) };
	const forged = [{ id: 1, uid: "t_aaaaaaaaaa", subject: "Open", status: "pending", handedOver }, { id: 2, uid: "t_bbbbbbbbbb", subject: "Handed over", status: "completed", handedOver }];
	const seeded = load({ branch: [{ type: "custom", customType: "todo/v1", data: { v: 1, tasks: forged, nextId: 3 } }] });
	await seeded.fire("session_start");
	await seeded.call({ action: "update", id: 1, status: "completed" });
	const pool = loadMove(), path = join(dir, "forged.json");
	await pool.fire("session_start");
	writeFileSync(path, JSON.stringify({ kind: "todo/move-v1", moveId: "254e8f04-84f2-4af2-b1f7-3b256156cc64", from: "sender", to: pool.sessionId, tasks: forged }));
	await pool.call({ action: "import", append: true, path });
	const copy = load();
	await copy.fire("session_start");
	writeFileSync(path, JSON.stringify({ v: 1, tasks: forged, nextId: 3 }));
	await copy.call({ action: "import", path });
	for (const h of [seeded, pool, copy]) {
		assert.equal(tasks(h).length, 2);
		assert.deepEqual(tasks(h).map(t => t.handedOver), [undefined, handedOver]);
	}
	await pool.fire("session_shutdown");
});

test("landed: a hand-over holds its dependents until every link of it is settled", async () => {
	const h = await start([{ subject: "Ship it" }, { subject: "Other blocker" }]);
	await h.call({ action: "create", tasks: [{ subject: "Needs the change", blockedBy: [1] }, { subject: "Needs both", blockedBy: [1, 2] }] });
	await handOver(h, { to: `${A} ${B}` });
	assert.deepEqual(tasks(h)[2].blockedBy, [1]);
	const held = /#3 Needs the change .*⛓ #1.*handed over, not landed/;
	assert.match(text(await h.call({ action: "list" })), held);
	assert.match(text(await h.call({ action: "get", id: 3 })), /blockedBy: #1 \(handed over, not landed\)/);
	assert.match(text(await h.call({ action: "update", id: 3, status: "in_progress" })), /⛓ #1.*handed over, not landed/);
	assert.deepEqual((await settle(h)).released, [], "B has not landed");
	assert.match(text(await h.call({ action: "list" })), held);
	assert.deepEqual(await settle(h, { link: "car:b1b2c3d" }), { ok: true, changed: true, cleared: [], released: [{ id: 3, uid: uid(h, 3) }] });
	assert.ok(!text(await h.call({ action: "list" })).includes("not landed"));
	assert.equal(tasks(h)[0].status, "completed");
	await unchanged(h, () => settle(h, { link: B }));
});

/** #1 is the todo the cars belong to, #2 the one that needs them landed. */
async function withDependent(h?: Harness) {
	h ??= await start([{ subject: "Ship it" }]);
	await h.call({ action: "create", subject: "Needs the change", blockedBy: [1] });
	const item = uid(h), needs = { id: 2, uid: uid(h, 2) };
	const held = async () => /not landed|\[(?:pending|in_progress)\] #1/.test(text(await h.call({ action: "list" })));
	return { h, item, needs, held };
}

test("a landing before the hand-over counts: of one car of two, of the only car, and after another car came back", async () => {
	const a = await withDependent();
	assert.deepEqual(await settle(a.h, { item: a.item, at: at(2) }), { ok: true, changed: true, cleared: [], released: [] });
	const sent = await handOver(a.h, { to: `${A} ${B}`, at: at(3) });
	assert.deepEqual([sent.unsettled, sent.released], [[B], []]);
	assert.deepEqual((await unchanged(a.h, () => handOver(a.h, { to: `${A} ${B}`, at: at(3) }))).unsettled, [B], "a repeat still says what is missing");
	assert.equal(await a.held(), true);
	assert.deepEqual((await settle(a.h, { item: a.item, link: B })).released, [a.needs]);
	assert.equal(await a.held(), false);

	const b = await withDependent(), A2 = `car:${"a2".padEnd(40, "0")}`;
	await handOver(b.h, { to: `${A} ${B}` });
	await reopen(b.h);
	await settle(b.h, { item: b.item, link: B, at: at(6) });
	assert.deepEqual((await handOver(b.h, { to: `${A2} ${B}`, at: at(7) })).unsettled, [A2]);
	assert.deepEqual((await settle(b.h, { item: b.item, link: A2 })).released, [b.needs]);
	assert.equal(await b.held(), false);

	const c = await withDependent();
	await settle(c.h, { item: c.item });
	await unchanged(c.h, () => settle(c.h, { item: c.item }));
	const late = await handOver(c.h);
	assert.deepEqual([late.status, late.unsettled, late.released], ["completed", [], [c.needs]], "the receipt itself frees them");
	assert.equal(await c.held(), false);
});

test("a landing for a todo that moved names its new session, and frees the dependent there", async () => {
	const h = loadMove(), pool = loadMove();
	for (const s of [h, pool]) await s.fire("session_start");
	await h.call({ action: "create", subject: "Ship it" });
	const { item, needs } = await withDependent(h);
	await h.call({ action: "create", subject: "Stays", waitsOn: A });
	await handOver(h);
	const moved = await h.call({ action: "move", ids: [1, 2], to: pool.sessionId });
	assert.equal((await unchanged(h, () => settle(h, { item }), "moved")).movedTo, pool.sessionId);
	assert.deepEqual((await settle(h)).released, [{ id: 3, uid: uid(h, 3) }], "without the todo it settles what is here");
	await pool.call({ action: "import", append: true, path: (moved.details as { movePath: string }).movePath });
	assert.deepEqual((await settle(pool, { item })).released, [needs]);
	for (const s of [h, pool]) await s.fire("session_shutdown");
});

test("a landing that names no todo here is refused; one whose todo was closed on its own still settles the rest", async () => {
	const h = await start([{ subject: "Done" }, { subject: "Waits", waitsOn: A }]);
	await h.call({ action: "update", id: 1, status: "completed" });
	const done = tasks(h)[0];
	await unchanged(h, () => settle(h, { item: "t_aaaaaaaaaa" }), "unknown");
	assert.deepEqual((await settle(h, { item: done.uid })).cleared, [{ id: 2, uid: uid(h, 2) }]);
	assert.deepEqual(tasks(h)[0], done);
});

test("released names only what can go on: not a dependent that still waits, but that one once its wait ends", async () => {
	const h = await start([{ subject: "Ship it" }]);
	await h.call({ action: "create", tasks: [{ subject: "Waits on B too", blockedBy: [1], waitsOn: B }, { subject: "Has a deadline", blockedBy: [1], until: "2099-12-01" }] });
	await handOver(h);
	assert.deepEqual((await settle(h)).released, []);
	assert.deepEqual((await settle(h, { link: B })).released, [{ id: 2, uid: uid(h, 2) }]);
});

test("landed, returned and sent again: the second trip of the same car starts unsettled", async () => {
	const { h, item, needs, held } = await withDependent();
	await handOver(h);
	await settle(h, { item, at: at(3) });
	await reopen(h, { reason: "reverted" });
	const again = await handOver(h, { at: at(7) });
	assert.deepEqual([again.unsettled, again.released], [[A], []]);
	await unchanged(h, () => settle(h, { item, at: at(3) }));
	assert.equal(await held(), true);
	assert.deepEqual((await settle(h, { item })).released, [needs]);
});

test("in whatever order and however often they arrive, receipts, returns and landings end in the same list", () => {
	let seed = 7;
	const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
	const shuffled = <T>(list: T[]) => list.map(v => [random(1e6), v] as const).sort((x, y) => x[0] - y[0]).map(([, v]) => v);
	type Send = (state: TaskState) => Outcome<TodoReply> | Outcome<SettleReply>;
	const item = "t_aaaaaaaaaa", first: TaskState = { nextId: 3, tasks: [
		{ id: 1, uid: item, subject: "Ship it", status: "in_progress", metadata: { waitsOn: A } }, { id: 2, uid: "t_bbbbbbbbbb", subject: "Needs it", status: "pending", blockedBy: [1] }] };
	const seen = { completed: 0, in_progress: 0, held: 0 };
	for (let round = 0; round < 400; round++) {
		// Up to three trips. Each hands over every car that is out; some cars land, and all but the last trip end with a return.
		const events: Send[] = [], trips = 1 + random(3);
		let minute = 0, name = 0, cars = Array.from({ length: 1 + random(2) }, () => `car:${String(++name).padStart(8, "0")}`);
		for (let trip = 1; trip <= trips; trip++) {
			// A later car of the same todo makes a second hand-over, with all of them.
			for (let grow = random(3) ? 1 : 2; grow; grow--) {
				const links = cars, receipt = at(++minute);
				events.push(s => handOver_(s, { item, links, receipt: "r", line: "l", at: receipt }));
				if (grow > 1) cars = [...cars, `car:${String(++name).padStart(8, "0")}`];
			}
			for (const link of cars) if (random(2)) { const when = at(++minute); events.push(s => settle_(s, { item, link, line: "l", at: when })); }
			if (trip === trips && random(2)) break;
			const back = cars[random(cars.length)], when = at(++minute);
			events.push(s => reopen_(s, { item, link: back, reason: "red", at: when }));
			// The same head again, or a repaired one.
			if (random(2)) cars = cars.map(car => (car === back ? `car:${String(++name).padStart(8, "0")}` : car));
		}
		const run = (order: Send[]) => {
			let state = first;
			const released = new Set<number>();
			for (const send of order) {
				const { reply, next } = send(state);
				if (next) state = next;
				if ("released" in reply) for (const { id } of reply.released) released.add(id);
			}
			const [{ status, metadata, handedOver, returned = [], settled = [] }, needs] = state.tasks;
			const last = Object.fromEntries([...returned].sort((x, y) => (x.at < y.at ? -1 : 1)).map(r => [r.link, r.at]));
			const held = heldBy(needs, state.tasks).length > 0;
			if (status === "completed" && !held) assert.ok(released.has(2), "the dependent was named as released");
			return { status, metadata, handedOver, held, last: Object.entries(last).sort(), settled: settled.map(s => `${s.link} ${s.at}`).sort() };
		};
		const expected = run(events);
		seen[expected.status as "completed"]++;
		if (expected.held) seen.held++;
		for (let i = 0; i < 8; i++) assert.deepEqual(run(shuffled([...events, ...events])), expected, `round ${round}`);
	}
	assert.ok(Object.values(seen).every(n => n > 40), JSON.stringify(seen));
});

test("landed: the satisfied part of each wait goes, and the reply and the todo say so", async () => {
	const h = await start([
		{ subject: "One link", waitsOn: "car:A1B2C3D" },
		{ subject: "Two links", waitsOn: `${A}  todo:t_k7wrx2jzfq` },
		{ subject: "A deadline too", waitsOn: A, until: "2099-12-01T09:00:00Z", metadata: { ticket: "MP-1" } },
		{ subject: "Prose", waitsOn: `${A} and then ask Pat` },
		{ subject: "Another car", waitsOn: B },
		{ subject: "Closed" },
	]);
	const before = tasks(h);
	const reply = await settle(h);
	assert.deepEqual(reply, { ok: true, changed: true, released: [{ id: 1, uid: uid(h, 1) }], cleared: [
		{ id: 1, uid: uid(h, 1) },
		{ id: 2, uid: uid(h, 2), waitsOn: "todo:t_k7wrx2jzfq" },
		{ id: 3, uid: uid(h, 3), until: "2099-12-01T09:00:00Z" },
	] });
	const now = tasks(h);
	assert.deepEqual(now.map(t => t.metadata), [undefined, { waitsOn: "todo:t_k7wrx2jzfq" }, { until: "2099-12-01T09:00:00Z", ticket: "MP-1" }, ...before.slice(3).map(t => t.metadata)]);
	assert.deepEqual(now[0].settled, [{ link: A, line: "landed 1.68.0 @ 9f9f9f9", at: at(9) }]);
	assert.deepEqual(now.slice(3), before.slice(3));
	assert.match(text(await h.call({ action: "get", id: 1 })), /settled: car:a1b2c3d0+ landed 1\.68\.0 @ 9f9f9f9/);
	await unchanged(h, () => settle(h));
});

test("landed with then: one new todo with those lines and its link of origin, once", async () => {
	const h = await start();
	const reply = await followUp(h);
	assert.deepEqual(reply, { ok: true, changed: true, id: 2, uid: uid(h, 2), status: "pending" });
	const { uid: id, ...made } = tasks(h)[1];
	assert.match(id!, /^t_[a-z2-7]{10}$/);
	assert.deepEqual(made, { id: 2, subject: "After car a1b2c3d", status: "pending", description: "- check ws01 runs 1.68.0\n- close MP-1", source: A });
	assert.match(text(await h.call({ action: "get", id: 2 })), /source: car:a1b2c3d/);
	assert.deepEqual(await unchanged(h, () => followUp(h, { link: "car:a1b2c3d", subject: "again" })), { ...reply, changed: false });
	await h.call({ action: "update", id: 2, status: "completed" });
	assert.equal((await unchanged(h, () => followUp(h))).status, "completed");
	assert.equal((await followUp(h, { link: `${A} todo:${uid(h)}` })).id, 3, "another origin is another todo");
	await h.call({ action: "delete", id: 3 });
	assert.equal((await unchanged(h, () => followUp(h, { link: `todo:${uid(h)} ${A}` }))).status, "deleted");
});

test("malformed requests are refused as invalid and write nothing", async () => {
	const h = await start([{ subject: "Ship it", waitsOn: A }]);
	const links = [undefined, "", "the train", "car:xyz", "car:a1b2c", `${A} soon`, "monitor:254e8f04-84f2-4af2-b1f7-3b256156cc64", 7];
	for (const to of links) await unchanged(h, () => handOver(h, { to }), "invalid");
	for (const link of [...links, `${A} ${B}`]) {
		await unchanged(h, () => reopen(h, { link }), "invalid");
		await unchanged(h, () => settle(h, { link }), "invalid");
	}
	for (const link of links) await unchanged(h, () => followUp(h, { link }), "invalid");
	for (const when of [undefined, "", "yesterday", "2026-12-23", "2026-12-23T10:00:00", "2026-02-30T10:00:00Z"]) {
		await unchanged(h, () => handOver(h, { at: when }), "invalid");
		await unchanged(h, () => reopen(h, { at: when }), "invalid");
		await unchanged(h, () => settle(h, { at: when }), "invalid");
	}
	for (const blank of [undefined, " ", 3]) {
		for (const field of ["item", "receipt", "line"]) await unchanged(h, () => handOver(h, { [field]: blank }), "invalid");
		await unchanged(h, () => reopen(h, { reason: blank }), "invalid");
		await unchanged(h, () => settle(h, { line: blank }), "invalid");
		await unchanged(h, () => followUp(h, { subject: blank }), "invalid");
		await unchanged(h, () => followUp(h, { lines: [blank] }), "invalid");
	}
	for (const lines of [undefined, [], "text"]) await unchanged(h, () => followUp(h, { lines }), "invalid");
	// Text never costs a return: it is folded to one line and cut.
	assert.equal((await handOver(h, { line: `train\n1224ha ${"x".repeat(2000)}` })).changed, true);
	const { line } = tasks(h)[0].handedOver!;
	assert.match(line, /^train 1224ha x+…$/);
	assert.equal(Array.from(line).length, 500);
});

test("only the active session answers, once, with the arguments as they stood at emit", async () => {
	const h = await start();
	const req = { v: 1, sessionId: h.sessionId, item: uid(h), to: A, receipt: "r", line: "train 1, car a", at: at(1), out: undefined as Promise<Reply> | undefined };
	for (const wrong of [{ v: 2 }, { sessionId: "other" }, { out: null }]) for (const event of ["hand-over", "reopen", "settle", "follow-up"]) {
		const data = { ...req, ...wrong };
		h.emit(`todo:${event}`, data);
		assert.equal(data.out, wrong.out === null ? null : undefined);
	}
	h.emit("todo:hand-over", req);
	const { out } = req;
	h.emit("todo:hand-over", req);
	assert.equal(req.out, out);
	req.to = B;
	await out;
	assert.equal(tasks(h)[0].handedOver!.to, A);
	const running = Promise.withResolvers<void>();
	void withSessionLock(h.sessionId, () => running.promise);
	const queued = reopen(h);
	await h.fire("session_shutdown");
	running.resolve();
	assert.equal((await queued).code, "blocked");
	assert.equal(tasks(h)[0].status, "completed");
	const late = { ...req, out: undefined };
	h.emit("todo:hand-over", late);
	assert.equal(late.out, undefined);
});

test("a hand-over waits for a running todo call and keeps its change; one asked from inside a guard is refused", async () => {
	const h = await start();
	const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
	let inside: Reply | undefined;
	h.emit("todo:guard", { v: 1, id: "slow", check: async () => { inside = await handOver(h); entered.resolve(); await resume.promise; } });
	const update = h.call({ action: "update", id: 1, owner: "me" });
	await entered.promise;
	assert.equal(inside!.code, "blocked");
	const pending = handOver(h);
	resume.resolve();
	await update;
	assert.equal((await pending).changed, true);
	assert.deepEqual([tasks(h)[0].owner, tasks(h)[0].status], ["me", "completed"]);
});

test("a failed append commits nothing and can be asked again", async () => {
	let fail = false;
	const h = await start(undefined, { failAppend: () => fail });
	fail = true;
	const reply = await handOver(h);
	assert.deepEqual([reply.ok, reply.code], [false, "blocked"]);
	assert.match(reply.refusal!, /disk full/);
	assert.equal(getState(h.sessionId).tasks[0].status, "pending");
	fail = false;
	assert.equal((await handOver(h)).changed, true);
});

test("on disk: a second pi on the same file writes nothing; reload keeps the hand-over and it reopens", async () => {
	const h = loadMove();
	await h.fire("session_start");
	await h.call({ action: "create", subject: "Ship it" });
	const file = h.manager.getSessionFile()!;
	assert.equal((await handOver(h)).changed, true);
	const copy = loadMove({ manager: SessionManager.open(file) });
	await copy.fire("session_start");
	const bytes = readFileSync(file);
	const refused = await reopen(copy);
	assert.equal(refused.code, "blocked");
	assert.match(refused.refusal!, /another live writer/);
	assert.deepEqual(readFileSync(file), bytes);
	await copy.fire("session_shutdown");
	await h.fire("session_shutdown");
	const again = loadMove({ manager: SessionManager.open(file) });
	await again.fire("session_start");
	assert.equal(tasks(again)[0].handedOver!.to, A);
	await unchanged(again, () => handOver(again));
	assert.equal((await reopen(again)).status, "in_progress");
	await again.fire("session_shutdown");
});

test("on disk: an idle pi that another pi has overtaken on the same file writes nothing", async () => {
	const idle = loadMove();
	await idle.fire("session_start");
	await idle.call({ action: "create", subject: "Ship it" });
	const file = idle.manager.getSessionFile()!, item = uid(idle);
	const other = SessionManager.open(file);
	other.appendCustomEntry("todo/v1", { v: 1, sessionId: idle.sessionId, tasks: [...tasks(idle), { id: 2, subject: "Added meanwhile", status: "pending" }], nextId: 3 });
	other.appendMessage({ role: "user", content: "go on", timestamp: Date.now() });
	const bytes = readFileSync(file);
	for (const ask of [handOver, reopen, settle, followUp]) {
		const refused = await ask(idle, { item });
		assert.deepEqual([refused.ok, refused.code], [false, "blocked"]);
		assert.match(refused.refusal!, /differs from this writer/);
	}
	assert.deepEqual(readFileSync(file), bytes);
	await idle.fire("session_shutdown");
	const again = loadMove({ manager: SessionManager.open(file) });
	await again.fire("session_start");
	assert.equal((await handOver(again)).changed, true);
	assert.deepEqual(tasks(again).map(t => t.status), ["completed", "pending"]);
	await again.fire("session_shutdown");
});

test("on disk: a session that has not written its first message yet can still record a receipt", async () => {
	const h = loadMove({ fresh: true });
	await h.fire("session_start");
	await h.call({ action: "create", subject: "Ship it" });
	assert.equal(existsSync(h.manager.getSessionFile()!), false);
	assert.equal((await handOver(h)).changed, true);
	h.manager.appendMessage({ role: "user", content: "start", timestamp: Date.now() });
	assert.equal((await reopen(h)).changed, true);
	await h.fire("session_shutdown");
	const again = loadMove({ manager: SessionManager.open(h.manager.getSessionFile()!) });
	await again.fire("session_start");
	assert.equal(tasks(again)[0].status, "in_progress");
	await again.fire("session_shutdown");
});

test("a write lands on the branch pi is on", async () => {
	const h = loadMove();
	await h.fire("session_start");
	const root = h.manager.getLeafId()!;
	await h.call({ action: "create", subject: "Ship it" });
	const item = uid(h);
	h.manager.branch(root);
	assert.equal((await handOver(h, { item })).code, "unknown");
	assert.equal(replayLedger(h.manager.getBranch()), undefined);
	await h.fire("session_shutdown");
});

test("a move and a session import carry the hand-over, so the holder of the todo reopens it", async () => {
	const h = loadMove();
	await h.fire("session_start");
	await h.call({ action: "create", subject: "Ship it" });
	const item = uid(h);
	await handOver(h);
	const pool = loadMove();
	await pool.fire("session_start");
	const moved = await h.call({ action: "move", ids: [1], to: pool.sessionId });
	const { movePath } = moved.details as { movePath: string };
	const gone = await unchanged(h, () => reopen(h, { item }), "moved");
	assert.equal(gone.movedTo, pool.sessionId);
	assert.equal((await unchanged(h, () => handOver(h, { item }), "moved")).movedTo, pool.sessionId);
	await pool.call({ action: "import", append: true, path: movePath });
	assert.equal(tasks(pool)[0].handedOver!.to, A);
	const heir = load();
	await heir.fire("session_start");
	const taken = await heir.call({ action: "import", session: pool.manager.getSessionFile() });
	assert.ok(!text(taken).startsWith("Error"), text(taken));
	for (const holder of [pool, heir]) assert.equal((await reopen(holder, { item })).status, "in_progress");
	for (const s of [h, pool]) await s.fire("session_shutdown");
});

test("lists written by 0.22.2 stay valid, and its schema reads a hand-over as completed", async () => {
	const old = { v: 1, tasks: [{ id: 1, uid: "t_aaaaaaaaaa", subject: "Ship it", status: "in_progress" }, { id: 2, uid: "t_bbbbbbbbbb", subject: "Next", status: "pending", blockedBy: [1] }], nextId: 3 };
	const h = load({ branch: [{ type: "custom", customType: "todo/v1", data: old }] });
	await h.fire("session_start");
	await handOver(h);
	const schema = structuredClone(TODO_V1_SCHEMA) as { $defs: { task: { properties: Record<string, unknown> } } };
	for (const key of ["handedOver", "returned", "settled", "source"]) {
		assert.ok(key in schema.$defs.task.properties, key);
		delete schema.$defs.task.properties[key];
	}
	assert.ok(Compile(schema as never).Check(snapshots(h.branch).at(-1)));
	assert.equal(tasks(h)[0].status, "completed");
	for (const bad of [{ to: "" }, { to: A }, "yes"]) assert.equal(isSnapshotV1({ v: 1, nextId: 2, tasks: [{ id: 1, subject: "x", status: "completed", handedOver: bad }] }), false);
});

test("the list, card, panel and /todos say handed over with the train and car, in zh-TW too, and hold dependents after the row fades", async (t) => {
	const h = await start([{ subject: "Ship it" }, { subject: "Other" }]);
	await h.call({ action: "create", subject: "Needs the change", blockedBy: [1] });
	await handOver(h);
	const theme = { fg: (_c: string, s: string) => s, strikethrough: (s: string) => `~${s}~` } as unknown as Theme;
	setActiveRenderSession(h.sessionId);
	let command!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
	registerTodosCommand({ registerCommand: (_: string, c: { handler: typeof command }) => { command = c.handler; } } as unknown as ExtensionAPI);
	const label = { C: ["handed over", "not landed"], "zh_TW.UTF-8": ["已交車", "尚未落地"] };
	t.after(() => { process.env.LC_ALL = "C"; });
	for (const [locale, [done, waits]] of Object.entries(label)) {
		process.env.LC_ALL = locale;
		let widget!: { render(width: number): string[] }, notice = "";
		const ui = { theme, notify: (s: string) => { notice = s; }, getToolsExpanded: () => true,
			setWidget: (_k: string, make?: (tui: object, t: Theme) => typeof widget) => { if (make) widget = make({ mode: "regular", requestRender() {} }, theme); } } as unknown as ExtensionUIContext;
		const overlay = new TodoOverlay();
		overlay.setUICtx(ui);
		overlay.update();
		await command("", { ...h.ctx, hasUI: true, ui } as ExtensionCommandContext);
		const list = await h.call({ action: "list" });
		const mark = new RegExp(`Ship it.*${done}.*train 1224ha, car a1b2c3d`);
		for (const [name, body] of Object.entries({ list: text(list), panel: widget.render(160).join("\n"), command: notice })) {
			assert.match(body, mark, name);
			assert.match(body, new RegExp(`Needs the change.*⛓ #1.*${waits}`), name);
			assert.ok(!body.includes("~Ship it~"), "a hand-over is not struck out as done");
		}
		assert.match(renderTodoResult(list, theme).render(200).join("\n"), new RegExp(`${done}.*train 1224ha, car a1b2c3d.*#1`));
		for (let view = 0; view < 2; view++) {
			overlay.hideCompletedTasksFromPreviousTurn();
			const body = widget.render(160).join("\n");
			assert.ok(!body.includes("Ship it"));
			assert.match(body, new RegExp(`Needs the change.*⛓ #1.*${waits}`), "the fold hides the row, not the hold");
			overlay.cycleView();
		}
		overlay.dispose();
	}
});

test("a receipt redraws the panel of an idle session, and a repeat does not", async (t) => {
	const theme = { fg: (_c: string, s: string) => s, strikethrough: (s: string) => s } as unknown as Theme;
	let widget: { render(width: number): string[] } | undefined, redraws = 0;
	const h = load({ ui: { theme, notify() {}, getToolsExpanded: () => false,
		setWidget: (_k: string, make?: (tui: object, t: Theme) => typeof widget) => { widget = make?.({ mode: "regular", requestRender: () => { redraws++; } }, theme); } } });
	setActiveRenderSession(h.sessionId);
	t.after(() => h.fire("session_shutdown"));
	await h.fire("session_start");
	await h.call({ action: "create", subject: "Ship it" });
	await h.fire("tool_execution_end", { toolName: "todo" });
	assert.match(widget!.render(120).join("\n"), /Ship it/);
	redraws = 0;
	await handOver(h);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(redraws, 1);
	assert.match(widget!.render(120).join("\n"), /handed over · train 1224ha/);
	await handOver(h);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(redraws, 1);
});

test("a snapshot copy keeps the records", async () => {
	const h = await start();
	await handOver(h);
	const path = join(dir, "copy.json");
	writeFileSync(path, JSON.stringify(snapshots(h.branch).at(-1)));
	const copy = load();
	await copy.fire("session_start");
	await copy.call({ action: "import", path });
	assert.equal((await reopen(copy)).status, "in_progress");
});

test("a box's question (`wait:` and 12 hex digits) is a link among others: each settles on its own, in any order; `wait:W12` stays a card's name", async () => {
	const W = "wait:123456abcdef", until = "2099-01-01T00:00:00.000Z";
	const waiting = async (...links: string[]) => {
		const h = await start(links.map((_, i) => ({ subject: `Wait ${i}` })));
		for (const [i, waitsOn] of links.entries()) await h.call({ action: "update", id: i + 1, waitsOn, until });
		return h;
	};
	const h = await waiting(`${A} ${W}`, `${A} ${W}`, "wait:W12", `${W}0`);
	const waits = () => tasks(h).map((t) => t.metadata?.waitsOn);
	assert.deepEqual((await settle(h, { link: A })).cleared?.map((c) => c.waitsOn), [W, W]);
	assert.deepEqual(waits(), [W, W, "wait:W12", `${W}0`]);
	await settle(h, { link: W });
	assert.deepEqual(tasks(h).map((t) => t.metadata), [{ until }, { until }, { waitsOn: "wait:W12", until }, { waitsOn: `${W}0`, until }]);
	const other = await waiting(`${A} ${W}`);
	assert.deepEqual((await settle(other, { link: W })).cleared?.map((c) => [c.waitsOn, c.until]), [[A, until]]);
	assert.deepEqual([W, `${W} ${A}`, "wait:W12", `${W}0`].map(waitKind), ["sb", "sb", "prose", "prose"]);
});

test("wait-answer: the boss's words go on the todo, and only the wait on that card ends", async () => {
	const h = await start([{ subject: "Deploy" }, { subject: "Prose" }, { subject: "Other" }]);
	const wait = (id: number, waitsOn: string) => h.call({ action: "update", id, waitsOn });
	await wait(1, `W12 ${A} card:wB/W12`);
	await wait(2, "W12, then the release");
	await wait(3, "W12");
	const answer = (fields: Record<string, unknown> = {}, words: Record<string, unknown> = {}) =>
		emit(h, "todo:wait-answer", { workspace: "wA", card: "W12", ...fields, item: itemOf(h, fields), answer: { text: "可以\n週一再上", at: at(3), where: "phone", ...words } });
	assert.deepEqual(await answer(), { ok: true, changed: true, id: 1, uid: uid(h), status: "pending" });
	assert.deepEqual(tasks(h)[0].metadata, { waitsOn: `${A} card:wB/W12`, waitAnswers: { "wA/W12": { text: "可以\n週一再上", at: at(3), where: "phone" } } });
	assert.equal(tasks(h)[2].metadata?.waitsOn, "W12", "another todo keeps its wait");
	assert.equal((await unchanged(h, () => answer())).changed, false);
	assert.equal((await unchanged(h, () => answer({}, { text: "older", at: at(2) }))).changed, false);
	await answer({}, { text: "不行", at: at(4) });
	assert.equal((tasks(h)[0].metadata!.waitAnswers as Record<string, { text: string }>)["wA/W12"].text, "不行");
	await answer({ item: uid(h, 2) });
	assert.equal(tasks(h)[1].metadata?.waitsOn, "W12, then the release", "prose may name more to wait on");
	await answer({ item: uid(h, 3) });
	assert.ok(!("waitsOn" in tasks(h)[2].metadata!));
	await unchanged(h, () => answer({}, { text: " " }), "invalid");
	await unchanged(h, () => answer({ item: "t_aaaaaaaaaa" }), "unknown");
});

import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { TodoChangeV1 } from "../src/ledger/contract.ts";
import { replayLedger } from "../src/ledger/delta.ts";
import { sessionBusy, withSessionLock } from "../src/state/session-lock.ts";
import { getState } from "../src/state/store.ts";
import { snapshots } from "./harness.ts";
import { loadMove } from "./move-harness.ts";

const dir = mkdtempSync(join(tmpdir(), "todo-move-event-"));
const previous = process.env.PI_CODING_AGENT_DIR;
before(() => { process.env.PI_CODING_AGENT_DIR = dir; });
after(() => {
	if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previous;
	rmSync(dir, { recursive: true, force: true });
});

type Harness = ReturnType<typeof loadMove>;
type Reply = { ok: true; movePath: string } | { ok: false; refusal: string };
const to = "backlog-0123456789abcdef";
const tasks = (h: Harness) => structuredClone(replayLedger(h.manager.getBranch())!.snapshot.tasks);
async function source() {
	const h = loadMove();
	await h.fire("session_start");
	await h.call({ action: "create", tasks: [
		{ subject: "send", metadata: { pool: { claim: "original" } } }, { subject: "stay" }, { subject: "old" },
	] });
	await h.call({ action: "delete", id: 3 });
	return h;
}
function request(h: Harness, fields: Record<string, unknown> = {}) {
	const req: Record<string, unknown> = { v: 1, sessionId: h.sessionId, ids: [1], to, expected: tasks(h), ...fields };
	h.emit("todo:move", req);
	assert.ok(req.out instanceof Promise, "emit must claim out synchronously");
	return req.out as Promise<Reply>;
}
function refused(reply: Reply, reason: RegExp) {
	assert.equal(reply.ok, false);
	assert.ok(!("movePath" in reply));
	assert.match(reply.refusal, reason);
}

test("only the active session answers; the capability probe is synchronous and never queues or writes", async () => {
	const h = loadMove();
	const probe = { v: 1, sessionId: h.sessionId, out: undefined as true | undefined };
	const ignored = (fields: Record<string, unknown> = {}) => {
		for (const event of ["todo:move-capable", "todo:move"]) {
			const data = { ...probe, ids: [1], to, expected: replayLedger(h.manager.getBranch())?.snapshot.tasks, ...fields };
			for (const req of [data, Object.freeze({ ...data })]) {
				const old = req.out;
				h.emit(event, req);
				assert.equal(req.out, old);
			}
		}
	};
	ignored();
	await h.fire("session_start");
	await h.call({ action: "create", subject: "not sent" });
	const journal = h.manager.getSessionFile()!, before = readFileSync(journal);
	ignored({ v: 2 });
	ignored({ sessionId: h.sessionId.slice(0, 8) });
	ignored({ sessionId: "another" });
	ignored({ out: Promise.resolve("taken") });
	ignored({ out: null });
	h.emit("todo:move", Object.freeze({ ...probe, ids: [1], to, expected: tasks(h) }));
	h.emit("todo:move-capable", probe);
	assert.equal(probe.out, true);
	assert.equal(sessionBusy(h.sessionId), false);
	await h.fire("session_shutdown");
	ignored({ out: undefined });
	await withSessionLock(h.sessionId, async () => {});
	assert.deepEqual(readFileSync(journal), before);
	assert.equal(h.events("todo:changed").length, 2);
});

test("a move captures its arguments before emit returns and publishes the confirmed tool move", async () => {
	const h = await source();
	const expected = tasks(h);
	const original = structuredClone(expected);
	const req = { v: 1, sessionId: h.sessionId, ids: [1], to, expected, out: undefined as Promise<Reply> | undefined };
	h.emit("todo:move", req);
	const pending = req.out;
	assert.ok(pending instanceof Promise);
	h.emit("todo:move", req);
	assert.equal(req.out, pending);
	req.ids[0] = 2;
	req.to = "another";
	req.expected[0]!.metadata!.pool = null;
	const reply = await pending;
	assert.equal(reply.ok, true);
	const disk = SessionManager.open(h.manager.getSessionFile()!);
	const after = replayLedger(disk.getBranch())!.snapshot.tasks;
	const moved = after[0]!.moved!;
	assert.equal(after[0]!.status, "deleted");
	assert.deepEqual(after.slice(1), original.slice(1));
	assert.deepEqual(getState(h.sessionId).tasks, after);
	assert.deepEqual(reply, { ok: true, movePath: join(dir, "todo-ledger", "moves", `${moved.moveId}.json`) });
	assert.deepEqual(JSON.parse(readFileSync(reply.movePath, "utf8")), {
		kind: "todo/move-v1", moveId: moved.moveId, from: h.sessionId, to, tasks: [original[0]],
	});
	assert.equal(h.events("todo:changed").length, 4);
	assert.equal(snapshots(disk.getBranch()).length, 3);
	await h.fire("session_shutdown");
});

test("malformed input cannot move tasks or opt into dropping dependencies", async () => {
	const h = await source();
	for (const expected of [undefined, null, {}, [null], []]) refused(await request(h, { expected }), /expected|snapshot/i);
	for (const ids of [undefined, [1, 1], [1.1], ["1"], [], null, 1]) refused(await request(h, { ids }), /ids/i);
	for (const dest of [undefined, null, 5, "../path", h.sessionId]) refused(await request(h, { to: dest }), /to|destination/i);
	await h.call({ action: "update", id: 2, addBlockedBy: [1] });
	refused(await request(h), /crosses/);
	refused(await request(h, { dropBlockers: true }), /dropBlockers/);
	assert.equal(snapshots(h.manager.getBranch()).length, 3);
	assert.equal(h.events("todo:changed").length, 4);
	await h.fire("session_shutdown");
});

test("compare the entire snapshot including unselected tasks, nested metadata, order and deletion tombstones", async () => {
	const h = await source();
	const all = tasks(h);
	const nested = structuredClone(all);
	nested[0]!.metadata!.pool = { claim: "stale" };
	for (const expected of [nested, all.slice(0, 2), all.toReversed(), [all[0], all[1], { ...all[2], subject: "old version" }]]) {
		refused(await request(h, { expected }), /snapshot/i);
	}
	const update = h.call({ action: "update", id: 2, owner: "new owner" });
	const queued = request(h, { expected: all });
	await update;
	refused(await queued, /snapshot/i);
	assert.equal(tasks(h)[1]!.owner, "new owner");
	assert.equal(snapshots(h.manager.getBranch()).length, 3);
	assert.equal(h.events("todo:changed").length, 4);
	await h.fire("session_shutdown");
});

test("a valid same-branch delta during an async guard cannot be overwritten by a stale move", async () => {
	const h = await source();
	const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
	h.emit("todo:guard", { v: 1, id: "pause", moves: true, check: () => { entered.resolve(); return resume.promise; } });
	const pending = request(h);
	await entered.promise;
	h.manager.appendCustomEntry("todo/delta-v1", {
		v: 1, sessionId: h.sessionId, base: h.manager.getLeafId(), nextId: 5,
		changes: [{ id: 4, subject: "arrived while waiting", status: "pending" }],
	});
	const journal = h.manager.getSessionFile()!, before = readFileSync(journal);
	resume.resolve();
	refused(await pending, /snapshot/i);
	assert.deepEqual(readFileSync(journal), before);
	assert.equal(tasks(h).length, 4);
	assert.equal(tasks(h)[0]!.status, "pending");
	assert.equal(h.events("todo:changed").length, 3);
	await h.fire("session_shutdown");
});

test("event moves use the tool's namespaces, opt-in guards, reentrancy rule and branch pin", async () => {
	const h = await source();
	h.emit("todo:namespace", { v: 1, ns: "pool", moves: true, validate: () => "live claim" });
	refused(await request(h), /metadata.pool refused #1: live claim/);
	h.emit("todo:namespace", { v: 1, ns: "pool", moves: true, validate: () => undefined });
	h.emit("todo:guard", { v: 1, id: "guard", check: () => undefined });
	refused(await request(h), /does not accept moves/);
	h.emit("todo:guard", { v: 1, id: "guard", moves: true, check: async (change: TodoChangeV1) => {
		assert.deepEqual(change.params, { action: "move", ids: [1], to });
		refused(await request(h), /inside guard/);
		return "still in use";
	} });
	refused(await request(h), /guard guard refused: still in use/);
	h.emit("todo:guard", { v: 1, id: "guard", moves: true, check: async () => { await h.fire("session_tree"); } });
	refused(await request(h), /branch changed/);
	const queued = request(h);
	h.manager.resetLeaf();
	h.manager.appendCustomEntry("other-branch", {});
	refused(await queued, /branch changed/);
	assert.equal(snapshots(h.manager.getEntries()).length, 2);
	await h.fire("session_shutdown");
});

test("a second live writer cannot send, even with a matching snapshot", async () => {
	const owner = await source();
	const h = loadMove({ manager: SessionManager.open(owner.manager.getSessionFile()!) });
	await h.fire("session_start");
	refused(await request(h), /another live writer/);
	assert.equal(snapshots(h.manager.getBranch()).length, 2);
	await h.fire("session_shutdown");
	await owner.fire("session_shutdown");
});

test("after failed sync only a current, exact retry verifies and republishes the same move without writing again", async (t) => {
	const h = await source();
	const ids = [2, 1], original = tasks(h);
	const lost = t.mock.method(fs, "fsyncSync", () => { throw new Error("sync lost"); });
	syncBuiltinESMExports();
	try {
		refused(await request(h, { ids }), /sync lost/);
		refused(await request(h, { ids }), /sync lost/);
	} finally {
		lost.mock.restore();
		syncBuiltinESMExports();
	}
	const moved = tasks(h);
	const movePath = join(dir, "todo-ledger", "moves", `${moved[0]!.moved!.moveId}.json`);
	assert.equal(h.events("todo:changed").length, 3);
	await h.call({ action: "create", subject: "after transfer" });
	const journal = h.manager.getSessionFile()!, before = readFileSync(journal);
	await h.fire("session_shutdown");
	const resumed = loadMove({ manager: SessionManager.open(journal) });
	await resumed.fire("session_start");
	for (const expected of [original, moved, tasks(resumed).slice(0, 2)]) refused(await request(resumed, { ids, expected }), /snapshot/i);
	refused(await request(resumed, { ids, to: "different" }), /already moved/);
	refused(await request(resumed), /already moved/);
	assert.equal(existsSync(movePath), false);
	assert.deepEqual(await request(resumed, { ids }), { ok: true, movePath });
	assert.deepEqual(JSON.parse(readFileSync(movePath, "utf8")).tasks, original.slice(0, 2));
	assert.deepEqual(readFileSync(journal), before);
	assert.equal(resumed.events("todo:changed").length, 1);
	await resumed.fire("session_shutdown");
});

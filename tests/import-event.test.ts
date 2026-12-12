import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { TodoChangeV1 } from "../src/ledger/contract.ts";
import { withSessionLock } from "../src/state/session-lock.ts";
import { getState } from "../src/state/store.ts";
import { snapshots, text } from "./harness.ts";
import { loadMove } from "./move-harness.ts";

const dir = mkdtempSync(join(tmpdir(), "todo-import-event-"));
const previous = process.env.PI_CODING_AGENT_DIR;
before(() => { process.env.PI_CODING_AGENT_DIR = dir; });
after(() => {
	if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previous;
	rmSync(dir, { recursive: true, force: true });
});

type Harness = ReturnType<typeof loadMove>;
type Reply = { ok: true; ids: number[] } | { ok: false; refusal: string };
const pool = { key: "work", item: "p_12345678", claim: "claim-1" };
function file(to: string) {
	const moveId = randomUUID();
	const path = `move ${moveId}.json`;
	const tasks = [
		{ id: 9, subject: "second", status: "pending", blockedBy: [3] },
		{ id: 3, subject: "first", status: "pending", metadata: { pool, waitsOn: "car:old text" } },
	];
	writeFileSync(join(dir, path), JSON.stringify({ kind: "todo/move-v1", from: "source", to, moveId, tasks }));
	return path;
}
function request(h: Harness, path: string, fields: Record<string, unknown> = {}) {
	const req: Record<string, unknown> = { v: 1, sessionId: h.sessionId, path, append: true, ...fields };
	h.emit("todo:import", req);
	assert.ok(req.out instanceof Promise, "emit must put the import promise in out before returning");
	return req.out as Promise<Reply>;
}
function refused(reply: Reply, reason: RegExp) {
	assert.equal(reply.ok, false);
	assert.ok(!("ids" in reply));
	assert.match(reply.refusal, reason);
}

test("the reply names just the committed local ids, in source order; concurrent retries share the tool's receipt", async () => {
	const h = loadMove({ cwd: dir });
	await h.fire("session_start");
	await h.call({ action: "create", subject: "already here" });
	const path = file(h.sessionId);
	const req = { v: 1, sessionId: h.sessionId, path, append: true, out: undefined as Promise<Reply> | undefined };
	h.emit("todo:import", req);
	const answer = req.out;
	assert.ok(answer instanceof Promise);
	h.emit("todo:import", req);
	assert.equal(req.out, answer);
	req.path = "another file";
	const retry = request(h, path);
	const tool = h.call({ action: "import", path, append: true });
	assert.deepEqual(await answer, { ok: true, ids: [2, 3] });
	assert.equal(h.events("todo:changed").length, 3, "restore, create, one import before the answer");
	assert.deepEqual(await retry, { ok: true, ids: [] });
	assert.match(text(await tool), /already imported/i);
	const disk = SessionManager.open(h.manager.getSessionFile()!);
	assert.equal(snapshots(disk.getBranch()).length, 2);
	assert.deepEqual(getState(h.sessionId).tasks.slice(1), [
		{ id: 2, origin: { session: "source", id: 3 }, subject: "first", status: "pending", metadata: { pool, waitsOn: "car:old text" } },
		{ id: 3, origin: { session: "source", id: 9 }, subject: "second", status: "pending", blockedBy: [2] },
	]);
	assert.equal(h.events("todo:changed").length, 3);
	await h.call({ action: "clear" });
	await h.fire("session_shutdown");
	const resumed = loadMove({ cwd: dir, manager: SessionManager.open(h.manager.getSessionFile()!) });
	await resumed.fire("session_start");
	assert.deepEqual(await request(resumed, path), { ok: true, ids: [] });
	assert.deepEqual(resumed.branch, []);
	assert.equal(resumed.events("todo:changed").length, 1);
});

test("todo:import replays deltas on the selected branch and verifies a receipt after restart", async () => {
	const h = loadMove({ cwd: dir });
	await h.fire("session_start");
	await h.call({ action: "create", subject: "checkpoint" });
	await h.call({ action: "create", subject: "before import" });
	const base = h.manager.getLeafEntry();
	assert.ok(base?.type === "custom" && base.customType === "todo/delta-v1");
	const path = file(h.sessionId);
	assert.deepEqual(await request(h, path), { ok: true, ids: [3, 4] });
	const receipt = h.manager.getLeafEntry();
	assert.ok(receipt?.type === "custom" && receipt.customType === "todo/v1");
	await h.call({ action: "update", id: 3, subject: "after import" });
	const edited = h.manager.getLeafEntry();
	assert.ok(edited?.type === "custom" && edited.customType === "todo/delta-v1");
	const journal = h.manager.getSessionFile()!;
	await h.fire("session_shutdown");

	const bytes = readFileSync(journal);
	const resumed = loadMove({ cwd: dir, manager: SessionManager.open(journal) });
	await resumed.fire("session_start");
	assert.deepEqual(await request(resumed, path), { ok: true, ids: [] });
	assert.deepEqual(readFileSync(journal), bytes);
	assert.equal(resumed.events("todo:changed").length, 1, "restore only");
	assert.deepEqual(getState(resumed.sessionId).tasks.map(t => t.subject), ["checkpoint", "before import", "after import", "second"]);

	// Pi can move the leaf before session_tree refreshes the live list. This branch has no receipt.
	resumed.manager.branch(base.id);
	assert.deepEqual(await request(resumed, path), { ok: true, ids: [3, 4] });
	assert.deepEqual(getState(resumed.sessionId).tasks.map(t => t.subject), ["checkpoint", "before import", "first", "second"]);
	await resumed.fire("session_shutdown");
});

test("a refusal after a durable import returns no proposed ids and retry confirms the same file", async (t) => {
	const h = loadMove({ cwd: dir });
	await h.fire("session_start");
	const path = file(h.sessionId);
	const sync = fs.fsyncSync;
	const lost = t.mock.method(fs, "fsyncSync", (fd: number) => {
		sync(fd);
		throw new Error("lost sync confirmation");
	});
	syncBuiltinESMExports();
	try {
		refused(await request(h, path), /lost sync confirmation/);
	} finally {
		lost.mock.restore();
		syncBuiltinESMExports();
	}
	const journal = h.manager.getSessionFile()!;
	assert.equal(snapshots(SessionManager.open(journal).getBranch()).at(-1)?.tasks.length, 2);
	const bytes = readFileSync(journal);
	assert.deepEqual(await request(h, path), { ok: true, ids: [] });
	assert.deepEqual(readFileSync(journal), bytes);
	assert.equal(h.events("todo:changed").length, 1, "neither an unconfirmed append nor a receipt emits a change");
	await h.fire("session_shutdown");
});

test("only a live exact session answers; other versions, occupied or unwritable slots cannot start an import", async () => {
	const h = loadMove({ cwd: dir });
	const req = { v: 1, sessionId: h.sessionId, path: file(h.sessionId), append: true };
	const unanswered = (data: Record<string, unknown>) => {
		const prior = data.out;
		h.emit("todo:import", data);
		assert.equal(data.out, prior);
	};
	unanswered(req);
	await h.fire("session_start");
	unanswered({ ...req, v: 2 });
	unanswered({ ...req, sessionId: h.sessionId.slice(0, 8) });
	unanswered({ ...req, sessionId: "another" });
	unanswered({ ...req, out: Promise.resolve("taken") });
	unanswered({ ...req, out: null });
	unanswered(Object.freeze({ ...req }));
	unanswered(Object.freeze({ ...req, out: undefined }));
	await withSessionLock(h.sessionId, async () => {});
	await h.fire("session_shutdown");
	unanswered(req);
	await withSessionLock(h.sessionId, async () => {});
	assert.deepEqual(snapshots(h.manager.getBranch()), []);
	assert.equal(h.events("todo:changed").length, 1);
});

test("a malformed request cannot select a different operation, a snapshot or someone else's move", async () => {
	const h = loadMove({ cwd: dir });
	await h.fire("session_start");
	const path = file(h.sessionId);
	for (const append of [false, undefined, 1, "true"]) refused(await request(h, path, { append }), /append/);
	for (const bad of [null, undefined, 2, "  "]) refused(await request(h, path, { path: bad }), /path/);
	refused(await request(h, path, { session: "wrong" }), /session/);
	refused(await request(h, file("wrong")), /destination/);
	writeFileSync(join(dir, path), JSON.stringify({ v: 1, tasks: [], nextId: 1 }));
	refused(await request(h, path), /todo\/move-v1/);
	refused(await request(h, "missing.json"), /ENOENT/);
	assert.deepEqual(snapshots(h.manager.getBranch()), []);
	assert.equal(h.events("todo:changed").length, 1);
});

test("namespace refusal, import opt-in and async sb-pool refusal leave no partial batch or receipt", async () => {
	const h = loadMove({ cwd: dir });
	await h.fire("session_start");
	const path = file(h.sessionId);
	h.emit("todo:namespace", { v: 1, ns: "pool", validate: () => "invalid item" });
	refused(await request(h, path), /metadata.pool refused #1: invalid item/);
	h.emit("todo:namespace", { v: 1, ns: "pool", validate: () => undefined });
	h.emit("todo:guard", { v: 1, id: "sb-pool", check: () => undefined });
	refused(await request(h, path), /does not accept imports/);
	const entered = Promise.withResolvers<TodoChangeV1>();
	const allow = Promise.withResolvers<string>();
	h.emit("todo:guard", { v: 1, id: "sb-pool", imports: true, check: (change: TodoChangeV1) => {
		entered.resolve(change);
		return allow.promise;
	} });
	const pending = request(h, path);
	const change = await entered.promise;
	assert.equal(change.op, "create");
	assert.deepEqual(change.params, { action: "import", path, append: true });
	assert.equal(change.sessionId, h.sessionId);
	assert.deepEqual(change.before, []);
	assert.deepEqual(change.after[0]?.metadata?.pool, pool);
	assert.equal(change.after.length, 2);
	assert.deepEqual(snapshots(h.manager.getBranch()), []);
	allow.resolve("claim expired");
	refused(await pending, /guard sb-pool refused: claim expired/);
	assert.deepEqual(snapshots(h.manager.getBranch()), []);
	assert.equal(h.events("todo:changed").length, 1);
	h.emit("todo:guard", { v: 1, id: "sb-pool", imports: true, check: () => undefined });
	assert.deepEqual(await request(h, path), { ok: true, ids: [1, 2] });
});

test("a guard cannot queue an import behind its own call", async () => {
	const h = loadMove({ cwd: dir, guardTimeoutMs: 1000 });
	await h.fire("session_start");
	const path = file(h.sessionId);
	let nested: Reply | undefined;
	h.emit("todo:guard", { v: 1, id: "recursive", imports: true, check: async () => {
		nested = await request(h, path);
		return "outer refusal";
	} });
	refused(await request(h, path), /outer refusal/);
	assert.ok(nested);
	refused(nested, /inside guard recursive/);
	assert.deepEqual(snapshots(h.manager.getBranch()), []);
});

test("a transfer pins its branch at emit, before waiting for the session queue", async () => {
	const h = loadMove({ cwd: dir });
	await h.fire("session_start");
	const gate = Promise.withResolvers<void>();
	const busy = withSessionLock(h.sessionId, () => gate.promise);
	const pending = request(h, file(h.sessionId));
	h.manager.resetLeaf();
	h.manager.appendCustomEntry("different-branch", {});
	gate.resolve();
	await busy;
	refused(await pending, /branch changed/);
	assert.deepEqual(snapshots(h.manager.getEntries()), []);
});

for (const interruption of ["shutdown", "replacement", "stale context", "replay"] as const) {
	test(`a ${interruption} during a guard invalidates the in-flight import`, async () => {
		const h = loadMove({ cwd: dir });
		await h.fire("session_start");
		const journal = h.manager.getSessionFile()!;
		const before = readFileSync(journal);
		h.emit("todo:guard", { v: 1, id: "pause", imports: true, check: async () => {
			switch (interruption) {
				case "shutdown": await h.fire("session_shutdown"); break;
				case "replacement": {
					const next = loadMove().manager;
					Object.defineProperty(h.ctx, "sessionManager", { value: next });
					await h.fire("session_start");
					break;
				}
				case "stale context": Object.defineProperty(h.ctx, "sessionManager", {
					get() { throw new Error("stale after session replacement"); },
				}); break;
				case "replay": await h.fire("session_tree"); break;
			}
		} });
		refused(await request(h, file(h.sessionId)), /session|branch|stale/);
		assert.deepEqual(readFileSync(journal), before);
		assert.deepEqual(snapshots(h.branch), []);
		assert.equal(getState(h.sessionId).tasks.length, 0);
	});
}

test("journal checks and a failed append cannot return proposed ids", async () => {
	const fresh = loadMove({ cwd: dir, fresh: true });
	await fresh.fire("session_start");
	refused(await request(fresh, file(fresh.sessionId)), /persisted session journal/);
	let fail = true;
	const h = loadMove({ cwd: dir, failAppend: () => fail });
	await h.fire("session_start");
	const path = file(h.sessionId);
	refused(await request(h, path), /disk full/);
	assert.deepEqual(snapshots(h.manager.getBranch()), []);
	assert.equal(h.events("todo:changed").length, 1);
	fail = false;
	assert.deepEqual(await request(h, path), { ok: true, ids: [1, 2] });
});

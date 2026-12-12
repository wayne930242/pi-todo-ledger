import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { isSnapshotV1 } from "../src/ledger/schema.ts";
import { withSessionLock } from "../src/state/session-lock.ts";
import { selectVisibleTasks } from "../src/state/selectors.ts";
import { getState } from "../src/state/store.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { loadMove as load } from "./move-harness.ts";
import { snapshots, text } from "./harness.ts";

const dir = mkdtempSync(join(tmpdir(), "todo-move-"));
const previous = process.env.PI_CODING_AGENT_DIR;
before(() => {
	process.env.PI_CODING_AGENT_DIR = dir;
});
after(() => {
	if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previous;
	rmSync(dir, { recursive: true, force: true });
});
const last = (h: ReturnType<typeof load>) => snapshots(h.branch).at(-1)!;
const batch = "11111111-1111-4111-8111-111111111111";
function file(to: string, tasks = [{ id: 5, subject: "moved task", status: "pending" }]) {
	const path = join(dir, `${to}.json`);
	writeFileSync(path, JSON.stringify({ kind: "todo/move-v1", moveId: batch, from: "sender", to, tasks }));
	return path;
}

test("a separate target appends a moved chain, keeping uid, fields and status; source tombstones stay closed", async () => {
	const a = load(),
		b = load();
	await a.call({ action: "create", subject: "stays" });
	await a.call({
		action: "create",
		subject: "first",
		anchor: "test code",
		graph: "single-loop",
		evidence: [{ command: "test code", result: "pass" }],
		metadata: { sb: { name: "worker" } },
		owner: "boss",
		points: 4,
		description: "details",
	});
	await a.call({ action: "create", subject: "next", blockedBy: [2] });
	await a.call({ action: "update", id: 2, status: "in_progress" });
	const [first, next] = last(a).tasks.slice(1);
	const result = await a.call({ action: "move", ids: [3, 2], to: b.sessionId });
	assert.match(text(result), /Moved/);
	const path = (result.details as { movePath: string }).movePath;
	assert.equal(statSync(path).mode & 0o077, 0);
	const listed = text(await a.call({ action: "list" }));
	assert.match(listed, /\[moved\] #2/);
	assert.ok(listed.includes(b.sessionId));
	const tomb = last(a).tasks[1]!;
	assert.equal(tomb.status, "deleted"); // v1 close guard ignores exactly this wire status
	assert.ok(Date.parse((tomb.moved as { at: string }).at));
	assert.deepEqual(
		selectVisibleTasks(getState(a.sessionId)).map((t) => t.id),
		[1],
	);
	assert.ok(isSnapshotV1(last(a)));
	assert.equal(a.events("todo:changed").length, 5);
	assert.match(text(await a.call({ action: "update", id: 2, subject: "edit" })), /moved/i);
	assert.match(text(await a.call({ action: "move", ids: [2], to: b.sessionId })), /already moved/i);
	rmSync(path);
	await a.fire("session_start");
	const events = a.events("todo:changed").length;
	const retry = await a.call({ action: "move", ids: [2, 3], to: b.sessionId });
	assert.equal((retry.details as { movePath: string }).movePath, path);
	assert.ok(statSync(path).isFile());
	assert.equal(a.events("todo:changed").length, events);
	await a.fire("session_shutdown");
	for (let i = 0; i < 3; i++) await b.call({ action: "create", subject: `old ${i}` });
	const original = last(b).tasks;
	assert.match(text(await b.call({ action: "import", path, append: true })), /Appended 2/);
	assert.deepEqual(last(b).tasks, [
		...original,
		{ ...first, id: 4, origin: { session: a.sessionId, id: 2 } },
		{ ...next, id: 5, blockedBy: [4], origin: { session: a.sessionId, id: 3 } },
	]);
	assert.equal(last(b).nextId, 6);
	assert.ok(isSnapshotV1(last(b)));
	assert.equal(b.events("todo:changed").length, 4);
});

test("move import refuses a runner result outside its namespace without writing a receipt", async () => {
	const b = load();
	const task = { id: 5, subject: "Runner task", status: "in_progress", check: { runner: "sb", result: "metadata.mine.result" } };
	const path = file(b.sessionId, [task]);
	assert.match(text(await b.call({ action: "import", path, append: true })), /^Error: .*metadata\.sb/s);
	assert.deepEqual(snapshots(b.branch), []);
});

test("crossing edges in both directions need explicit removal", async () => {
	const a = load();
	await a.call({ action: "create", subject: "begin" });
	await a.call({ action: "create", subject: "middle", blockedBy: [1] });
	await a.call({ action: "create", subject: "end", blockedBy: [2] });
	for (const ids of [[1], [3], [2]]) assert.match(text(await a.call({ action: "move", ids, to: "target" })), /dropBlockers/);
	assert.equal(snapshots(a.branch).length, 3);
	const moved = await a.call({ action: "move", ids: [2], to: "target", dropBlockers: true });
	assert.match(text(moved), /Moved/);
	assert.equal(last(a).tasks[2]!.blockedBy, undefined);
	const payload = JSON.parse(readFileSync((moved.details as { movePath: string }).movePath, "utf8"));
	assert.equal(payload.tasks[0].blockedBy, undefined);
});

test("source namespace can veto a move before publication or mutation", async () => {
	const a = load();
	await a.call({ action: "create", subject: "child", metadata: { sb: "running" } });
	a.emit("todo:namespace", {
		v: 1,
		ns: "sb",
		moves: true,
		validate: (_: unknown, _task: unknown, op: string) => (op === "move" ? "child still runs" : undefined),
	});
	const r = await a.call({ action: "move", ids: [1], to: "target" });
	assert.match(text(r), /child still runs/);
	assert.equal(last(a).tasks[0]!.status, "pending");
	assert.equal(a.events("todo:changed").length, 1);
});

test("receipts survive another write, clear and restored target process; retries do not write", async () => {
	const b = load();
	const path = file(b.sessionId);
	const input = { action: "import", path, append: true };
	assert.match(text(await b.call(input)), /Appended 1/);
	await b.call({ action: "create", subject: "also new" });
	await b.call({ action: "clear" });
	b.manager.appendCustomEntry("unrelated", "x".repeat(128 * 1024));
	await b.fire("session_shutdown");
	const restored = load({ manager: SessionManager.open(b.manager.getSessionFile()!), branch: b.branch });
	await restored.fire("session_start");
	const count = snapshots(restored.branch).length;
	assert.match(text(await restored.call(input)), /already imported/i);
	assert.equal(snapshots(restored.branch).length, count);
	assert.equal(restored.events("todo:changed").length, 1);
	assert.equal(last(restored).tasks.length, 0);
});

test("legacy delete projection removes wait fields from value and task; transfer preserves them", async () => {
	const a = load(),
		b = load();
	const wait = { waitsOn: "item:p_k7wrx2jzfq todo:abcd1234#7", until: "2099-01-01" };
	await a.call({ action: "create", subject: "held", ...wait });
	const seen: unknown[] = [];
	for (const ns of ["waitsOn", "until"])
		a.emit("todo:namespace", {
			v: 1,
			ns,
			validate: (value: unknown, t: { metadata?: unknown; moved?: unknown }, op: string) => {
				seen.push([ns, op, value, t.metadata, t.moved]);
			},
		});
	const r = await a.call({ action: "move", ids: [1], to: b.sessionId });
	assert.deepEqual(seen, [
		["waitsOn", "delete", undefined, undefined, undefined],
		["until", "delete", undefined, undefined, undefined],
	]);
	const path = (r.details as { movePath: string }).movePath;
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).tasks[0].metadata, wait);
	assert.doesNotMatch(text(await a.call({ action: "list" })), /⏸/);
	rmSync(path);
	await a.fire("session_start");
	await a.call({ action: "move", ids: [1], to: b.sessionId });
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).tasks[0].metadata, wait, "a retry can reconstruct the wait");
	await b.call({ action: "import", append: true, path });
	assert.deepEqual(last(b).tasks[0]!.metadata, wait);
});

test("a legacy namespace sees a deletion, and a guard must opt in to judging a whole source batch", async () => {
	const a = load();
	await a.call({ action: "create", subject: "guarded", metadata: { run: "busy" } });
	a.emit("todo:namespace", {
		v: 1,
		ns: "run",
		validate: (_: unknown, _task: unknown, op: string) => (op === "delete" ? "still busy" : undefined),
	});
	const input = { action: "move", ids: [1], to: "new-owner" };
	assert.match(text(await a.call(input)), /still busy/);
	a.emit("todo:namespace", { v: 1, ns: "run", validate: () => undefined });
	a.emit("todo:guard", { v: 1, id: "queue", check: () => undefined });
	assert.match(text(await a.call(input)), /does not accept moves/);
	a.emit("todo:guard", {
		v: 1,
		id: "queue",
		moves: true,
		check: (change: { op: string }) => (change.op === "move" ? "try later" : undefined),
	});
	assert.match(text(await a.call(input)), /try later/);
	assert.equal(snapshots(a.branch).length, 1);
});

test("append failure leaves the source intact and publishes no file; a destination can retry after its own failure", async () => {
	let fail = false;
	const a = load({ failAppend: () => fail }),
		b = load({ failAppend: () => fail });
	await a.call({ action: "create", subject: "durable" });
	fail = true;
	const args = { action: "move", ids: [1], to: b.sessionId };
	const failed = await a.call(args);
	assert.match(text(failed), /disk full/);
	assert.equal(last(a).tasks[0]!.status, "pending");
	assert.equal(a.events("todo:changed").length, 1);
	assert.equal((failed.details as { movePath?: string }).movePath, undefined);
	fail = false;
	const moved = await a.call(args);
	const input = { action: "import", append: true, path: (moved.details as { movePath: string }).movePath };
	fail = true;
	assert.match(text(await b.call(input)), /disk full/);
	assert.equal(snapshots(b.branch).length, 0);
	fail = false;
	assert.match(text(await b.call(input)), /Appended 1/);
});

test("destination syntax accepts pi ids but never paths, padded names or journal file names", async () => {
	const a = load();
	await a.call({ action: "create", subject: "retain me" });
	for (const to of ["not/there.jsonl", "actual.jsonl", "name\\else", ".foo", "foo-", "tab name", "ok\n"]) {
		assert.match(text(await a.call({ action: "move", ids: [1], to })), /invalid destination/);
	}
	assert.equal(last(a).tasks[0]!.status, "pending");
	assert.match(text(await a.call({ action: "move", ids: [1], to: "X.2_valid-id" })), /Moved/);
});

test("bad identity or edges refuse the whole target append", async () => {
	const b = load();
	await b.call({ action: "create", subject: "existing" });
	const uid = last(b).tasks[0]!.uid,
		base = { id: 9, status: "completed", subject: "new" };
	const path = file(b.sessionId);
	for (const [tasks, message] of [
		[[base, { ...base, id: 10, uid }], /uid.*already exists/],
		[[base, { ...base }], /duplicate task id/],
		[[{ ...base, blockedBy: [1] }], /not in this move/],
		[[{ ...base, blockedBy: [9] }], /cycle/],
		[[{ ...base, status: "deleted" }], /tombstone/],
	] as const) {
		writeFileSync(path, JSON.stringify({ kind: "todo/move-v1", moveId: batch, from: "sender", to: b.sessionId, tasks }));
		assert.match(text(await b.call({ action: "import", append: true, path })), message);
	}
	assert.equal(snapshots(b.branch).length, 1);
});

test("two OS processes exchange only the file path", () => {
	const run = (script: string, args: string[] = []) =>
		execFileSync(
			process.execPath,
			["--input-type=module", "-e", `import {loadMove as load} from './tests/move-harness.ts'; ${script}`, ...args],
			{
				encoding: "utf8",
			},
		).trim();
	const path = run(
		`const a=load({sessionId:'external-source'}); await a.call({action:'create',subject:'cross process'}); console.log((await a.call({action:'move',ids:[1],to:'external-target'})).details.movePath);`,
	);
	const result = run(
		`const b=load({sessionId:'external-target'}); await b.call({action:'create',subject:'existing'}); const r=await b.call({action:'import',path:process.argv[1],append:true}); if(r.isError) throw Error(r.content[0].text); console.log(JSON.stringify(b.events('todo:changed').at(-1).tasks));`,
		[path],
	);
	assert.deepEqual(
		JSON.parse(result).map((t: { id: number; subject: string }) => [t.id, t.subject]),
		[
			[1, "existing"],
			[2, "cross process"],
		],
	);
});

test("transfer captures the branch at enqueue, not after a waiting call releases the queue", async () => {
	const h = load();
	await h.call({ action: "create", subject: "first branch" });
	h.manager.appendCustomEntry("old-tip", {});
	const gate = Promise.withResolvers<void>();
	const busy = withSessionLock(h.sessionId, () => gate.promise);
	const queued = h.call({ action: "import", append: true, path: file(h.sessionId) });
	h.manager.resetLeaf();
	h.manager.appendCustomEntry("unrelated", {});
	h.branch.length = 0;
	await h.fire("session_tree");
	gate.resolve();
	await busy;
	assert.match(text(await queued), /branch changed/);
	assert.equal(snapshots(h.branch).length, 0);
});

test("a same-branch non-ledger append during a move guard is not a branch switch", async () => {
	const h = load();
	await h.call({ action: "create", subject: "same branch" });
	h.manager.appendCustomEntry("tip", {});
	h.emit("todo:guard", {
		v: 1,
		id: "append",
		moves: true,
		check: () => {
			h.manager.appendCustomEntry("tip-child", {});
		},
	});
	assert.match(text(await h.call({ action: "move", ids: [1], to: "other" })), /Moved/);
});

test("switching the branch during a move guard cannot move or receive tasks from the old branch", async () => {
	for (const action of ["move", "import"]) {
		const h = load();
		await h.call({ action: "create", subject: "old branch" });
		h.emit("todo:guard", {
			v: 1,
			id: "switch",
			moves: true,
			imports: true,
			check: async () => {
				h.branch.splice(0, h.branch.length);
				h.manager.resetLeaf();
				await h.fire("session_tree");
			},
		});
		const input = action === "move" ? { action, ids: [1], to: "new-owner" } : { action, path: file(h.sessionId), append: true };
		const r = await h.call(input);
		assert.match(text(r), /branch changed/);
		assert.deepEqual(snapshots(h.branch), []);
		assert.equal(getState(h.sessionId).tasks.length, 0);
	}
});

test("an append checks destination, file kind and the target import guard", async () => {
	const b = load(),
		path = file("someone-else");
	assert.match(text(await b.call({ action: "import", append: true, path })), /destination/i);
	const right = file(b.sessionId);
	assert.match(text(await b.call({ action: "import", path: right })), /snapshot schema/);
	b.emit("todo:guard", { v: 1, id: "review", check: () => undefined });
	assert.match(text(await b.call({ action: "import", append: true, path: right })), /does not accept imports/);
	assert.equal(snapshots(b.branch).length, 0);
});

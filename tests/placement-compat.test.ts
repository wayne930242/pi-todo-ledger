import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { TodoChangedEventV1 } from "../src/ledger/contract.ts";
import { replayLedger } from "../src/ledger/delta.ts";
import { checkedMove } from "../src/ledger/move.ts";
import type { DisplayDetails, Task } from "../src/tool/types.ts";
import { load, text, type Harness } from "./harness.ts";
import { loadMove } from "./move-harness.ts";

const dir = mkdtempSync(join(tmpdir(), "todo-placement-"));
const previous = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = dir;
after(() => {
	if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previous;
	rmSync(dir, { recursive: true, force: true });
});
const last = (h: Harness) => replayLedger(h.ctx.sessionManager.getBranch())!.snapshot;
const events = (h: Harness) => h.events("todo:changed") as TodoChangedEventV1[];
const row = (id: number, extra: Partial<Task> = {}): Task => ({ id, subject: `task ${id}`, status: "pending", ...extra });
async function restore(tasks: Task[]) {
	const h = load({ branch: [{ type: "custom", customType: "todo/v1", data: { v: 1, tasks, nextId: tasks.length + 1 } }] });
	await h.fire("session_start");
	return h;
}
async function ok(h: Harness, params: Record<string, unknown>) {
	const r = await h.call(params);
	assert.ok(!r.isError && !(r.details as DisplayDetails).error, text(r));
	return r.details as DisplayDetails;
}
const order = async (h: Harness) => (await ok(h, { action: "list" })).rows!.map(t => t.id);

test("a move and its retry omit local positions even for a receiver that copies unknown fields", async t => {
	const h = loadMove({ cwd: dir });
	t.after(async () => { await h.fire("session_shutdown"); });
	await ok(h, { action: "create", tasks: [{ subject: "one", metadata: { order: 77 } }, { subject: "two", waitsOn: "CI" }] });
	await ok(h, { action: "update", id: 2, before: 1 });
	const original = last(h);
	writeFileSync(join(dir, "copy.json"), JSON.stringify(original));
	const copy = load({ cwd: dir });
	await ok(copy, { action: "import", path: "copy.json" });
	assert.deepEqual(await order(copy), [2, 1]);
	const move = { action: "move", ids: [2, 1], to: "older-receiver" };
	const path = (await ok(h, move)).movePath!;
	const wire = readFileSync(path, "utf8");
	const file = checkedMove(JSON.parse(wire));
	assert.deepEqual(last(h).tasks.map(({ moved, ...task }) => ({ ...task, status: moved!.status })), original.tasks);
	const sent = events(h).length;
	rmSync(path);
	assert.equal((await ok(h, { ...move, ids: [1, 2] })).movePath, path);
	assert.equal(readFileSync(path, "utf8"), wire);
	assert.equal(events(h).length, sent);
	// 0.20.0 assigns new IDs in source ID order and retains unknown task fields. Replay that checkpoint after upgrade.
	const upgraded = await restore([row(1), ...file.tasks.map((task, i) => ({ ...task, id: i + 2, origin: { session: file.from, id: task.id } }))]);
	assert.deepEqual(last(upgraded).tasks.map(task => task.id), [1, 2, 3]);
	assert.deepEqual(await order(upgraded), [1, 2, 3]);
	assert.deepEqual(file.tasks, original.tasks.map(({ order, ...task }) => task));
});

test("a received file that still has ranks appends once, after both ranked and unranked tasks", async t => {
	const h = loadMove({ cwd: dir });
	t.after(async () => { await h.fire("session_shutdown"); });
	await ok(h, { action: "create", tasks: [{ subject: "one" }, { subject: "two" }] });
	await ok(h, { action: "update", id: 2, before: 1 });
	await ok(h, { action: "create", subject: "old append" });
	const tasks = [row(8, { order: -10, blockedBy: [6] }), row(6, { order: 100 })];
	writeFileSync(join(dir, "incoming.json"), JSON.stringify({ kind: "todo/move-v1", from: "sender", to: h.sessionId,
		moveId: "11111111-1111-4111-8111-111111111111", tasks }));
	const append = { action: "import", append: true, path: "incoming.json" };
	await ok(h, append);
	const received = events(h).length;
	await ok(h, append);
	assert.equal(events(h).length, received);
	assert.deepEqual(await order(h), [2, 1, 3, 4, 5]);
	assert.deepEqual(last(h).tasks.slice(3).map(t => [t.origin?.id, t.order, t.blockedBy]), [[6, undefined, undefined], [8, undefined, [4]]]);
});

for (const action of ["update", "create"]) test(`${action} placement reports each reranked task's own proof, like todo:phase`, async t => {
	const repo = join(dir, action);
	const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
		"-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd: dir, encoding: "utf8" }).trim();
	git("init", "-q", "-b", "main", repo);
	git("-C", repo, "commit", "-q", "--allow-empty", "-m", "fixture");
	const binding = { repo, ref: "main" };
	const heads = [{ ...binding, sha: git("-C", repo, "rev-parse", "HEAD") }];
	writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: "node --test", check: "tsc" } }));
	const h = loadMove({ cwd: repo });
	t.after(async () => { await h.fire("session_shutdown"); });
	const testCheck = { commands: ["npm test"], new: [0] };
	await ok(h, { action: "create", tasks: ["no child", "red child", "parent run", "red and green child"].map((subject, i) => ({
		subject, metadata: { boundBranch: binding }, check: i === 2 ? { commands: ["npm run check"] } : testCheck,
	})) });
	const uids = last(h).tasks.map(task => task.uid!);
	const at = new Date().toISOString();
	h.manager.appendCustomEntry("todo/witness", { v: 1, session: h.sessionId, toolCallId: "own", command: "npm run check", heads, at });
	for (const item of [uids[1], uids[3]]) {
		const child = SessionManager.create(repo, join(dir, "children"));
		child.appendMessage({ role: "user", content: "start", timestamp: Date.now() });
		const session = child.getSessionId();
		child.appendCustomEntry("todo/v1", { v: 1, sessionId: session, tasks: [], nextId: 1, parent: { session: h.manager.getSessionFile(), item } });
		const run = { v: 1, session, command: "npm test", heads, at };
		child.appendCustomEntry("todo/witness-fail", { ...run, toolCallId: "red", exitCode: 1 });
		if (item === uids[3]) child.appendCustomEntry("todo/witness", { ...run, toolCallId: "green" });
		const call = { toolName: "subagent", toolCallId: item, input: { item } };
		await h.fire("tool_call", call);
		await h.fire("tool_result", { ...call, content: [], isError: false,
			details: { status: "started", id: session, item, name: "worker", sessionFile: child.getSessionFile() } });
	}
	const old = last(h).tasks, count = events(h).length;
	await ok(h, action === "update" ? { action, id: 4, before: 1 } : { action, subject: "new", before: 1 });
	assert.equal(events(h).length, count + 1);
	assert.deepEqual(last(h).tasks.slice(0, 4).map(({ order, ...task }) => task), old);
	const query = { v: 1, session: h.sessionId, items: uids, fresh: true, out: undefined as Promise<{ items: Record<string, { phase: string }> }> | undefined };
	h.emit("todo:phase", query);
	const { items } = await query.out!;
	assert.deepEqual(uids.map(uid => items[uid].phase), ["locked", "armed", "shown", "shown"]);
	const phases = events(h).at(-1)!.phases!;
	assert.deepEqual(uids.map(uid => phases[uid]), uids.map(uid => items[uid].phase));
	if (action === "create") assert.equal(phases[last(h).tasks[4].uid!], "none");
	assert.equal((await h.call({ action: "update", id: 1, status: "completed" })).isError, true);
	await ok(h, { action: "update", id: 4, status: "completed" });
});

test("a gap takes a move and a batch without rewriting neighbors or saving prerequisite promotion", async () => {
	const h = await restore([row(1, { order: 100 }), row(2, { order: 200 }), row(3, { order: 300, metadata: { frozen: true } }), row(4)]);
	const existing = last(h).tasks.slice(0, 3);
	h.emit("todo:namespace", { v: 1, ns: "frozen", validate: () => "must not rewrite" });
	await ok(h, { action: "update", id: 4, before: 2, addBlockedBy: [3] });
	assert.deepEqual(await order(h), [1, 3, 4, 2]);
	await ok(h, { action: "create", before: 2, tasks: [{ subject: "a" }, { subject: "b" }] });
	await ok(h, { action: "update", id: 4, removeBlockedBy: [3] });
	assert.deepEqual(await order(h), [1, 4, 5, 6, 2, 3]);
	assert.deepEqual(last(h).tasks.slice(0, 3), existing);
	assert.ok(last(h).tasks.every(t => Number.isSafeInteger(t.order)));
});

test("an exhausted gap changes only a local range and validates each change, including a neighbor's veto", async () => {
	const h = await restore([1, 2, 3, 4, 5, 6].map(id => row(id, { order: id, metadata: { team: true } })));
	const before = last(h), count = events(h).length, checked: number[] = [];
	const place = { action: "update", id: 6, before: 2 };
	h.emit("todo:namespace", { v: 1, ns: "team", validate: (_value: unknown, task: Task) => task.id === 6 ? undefined : "neighbor veto" });
	assert.match(text(await h.call(place)), /neighbor veto/);
	assert.deepEqual(last(h), before);
	assert.equal(events(h).length, count);
	h.emit("todo:namespace", { v: 1, ns: "team", validate: (_value: unknown, task: Task) => { checked.push(task.id); } });
	await ok(h, place);
	assert.deepEqual(await order(h), [1, 6, 2, 3, 4, 5]);
	const changed = last(h).tasks.filter((task, i) => task.order !== before.tasks[i].order);
	assert.deepEqual(checked.sort(), changed.map(t => t.id));
	assert.equal(changed.length, 2, "one neighbor and the source suffice");
});

test("an unranked tail stays behind the edited range; extreme ties cannot exhaust safe integer positions", async () => {
	const h = await restore([row(1, { order: 10 }), row(2), row(3), row(4), row(5)]);
	await ok(h, { action: "update", id: 5, before: 3 });
	assert.deepEqual(await order(h), [1, 2, 5, 3, 4]);
	const ranks = last(h).tasks.map(t => t.order);
	assert.deepEqual([ranks[0], ranks[2], ranks[3]], [10, undefined, undefined]);
	assert.ok(Number.isSafeInteger(ranks[1]) && Number.isSafeInteger(ranks[4]));
	for (const extreme of [-Number.MAX_VALUE, -0.5, Number.MAX_VALUE]) {
		const tied = await restore([row(1, { order: extreme }), row(2, { order: extreme }), row(3)]);
		await ok(tied, { action: "update", id: 3, before: 2 });
		assert.deepEqual(await order(tied), [1, 3, 2]);
		assert.ok(last(tied).tasks.every(t => t.order === extreme || Number.isSafeInteger(t.order)));
	}
});

test("a long prerequisite refusal keeps both ends and omits the middle without committing", async () => {
	const n = 1500;
	const h = await restore(Array.from({ length: n }, (_, i) => row(i + 1, i + 1 < n ? { blockedBy: [i + 2] } : {})));
	const count = events(h).length;
	const failure = await h.call({ action: "update", id: 1, before: n, owner: "not committed" });
	assert.equal(failure.isError, true);
	assert.ok(text(failure).length < 256, `refusal length ${text(failure).length}`);
	assert.match(text(failure), /blockedBy: #1 → #2 .*….*#1499 → #1500\)/);
	assert.equal(last(h).tasks[0].owner, undefined);
	assert.equal(events(h).length, count);
});

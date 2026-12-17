import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { SessionManager, type ExtensionUIContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Compile } from "typebox/compile";
import type { TodoChangedEventV1, TodoChangeV1 } from "../src/ledger/contract.ts";
import { replayLedger } from "../src/ledger/delta.ts";
import { isSnapshotV1, TODO_V1_SCHEMA } from "../src/ledger/schema.ts";
import { setActiveRenderSession } from "../src/todo.ts";
import { TodoOverlay } from "../src/todo-overlay.ts";
import { TodoParamsSchema, type DisplayDetails, type Task } from "../src/tool/types.ts";
import { planView } from "../src/view/plan.ts";
import { load, snapshots, text, type Harness } from "./harness.ts";
import { loadMove } from "./move-harness.ts";

const ids = (tasks: readonly { id: number }[]) => tasks.map(t => t.id);
const last = (h: Harness) => replayLedger(h.ctx.sessionManager.getBranch())!.snapshot;
const changed = (h: Harness) => h.events("todo:changed") as TodoChangedEventV1[];
const task = (id: number, extra: Partial<Task> = {}): Task => ({ id, subject: `task-${id}`, status: "pending", ...extra });
const batch = (n: number) => ({ action: "create", tasks: Array.from({ length: n }, (_, i) => ({ subject: `task-${i + 1}` })) });
const place = (id: number, before: number) => ({ action: "update", id, before });
const checkpoint = (tasks: Task[]) => ({ type: "custom", customType: "todo/v1", data: { v: 1, tasks, nextId: tasks.length + 1 } });
async function ok(h: Harness, params: Record<string, unknown>) {
	const r = await h.call(params);
	assert.ok(!r.isError, text(r));
	assert.doesNotMatch(text(r), /^Error:/);
	return r;
}
async function list(h: Harness, status?: string) {
	const r = await ok(h, { action: "list", status });
	const rows = ids((r.details as DisplayDetails).rows ?? []);
	assert.deepEqual([...text(r).matchAll(/^\[\w+\] #(\d+)/gm)].map(m => Number(m[1])), rows, "text and transcript card agree");
	return rows;
}
async function refused(h: Harness, params: Record<string, unknown>, reason: RegExp) {
	const count = snapshots(h.branch).length, events = changed(h).length;
	const r = await h.call(params);
	assert.equal(r.isError, true, JSON.stringify(params));
	assert.match(text(r), reason);
	assert.equal(snapshots(h.branch).length, count);
	assert.equal(changed(h).length, events);
}
function temp(ctx: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "todo-order-"));
	ctx.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("before is one guarded edit: update, single create and batch create; storage stays in ID order", async () => {
	const h = load();
	await ok(h, batch(3));
	const original = structuredClone(last(h));
	const seen: TodoChangeV1[] = [];
	h.emit("todo:guard", { v: 1, id: "observe", check: (c: TodoChangeV1) => { seen.push(c); } });
	await ok(h, place(3, 1));
	assert.deepEqual(await list(h), [3, 1, 2]);
	assert.deepEqual(seen[0].before, original.tasks);
	assert.deepEqual(seen[0].after, last(h).tasks);
	const reranked = last(h).tasks.filter(t => t.order !== undefined);
	assert.deepEqual(Object.keys(changed(h).at(-1)!.phases!).sort(), reranked.map(t => t.uid!).sort());
	assert.deepEqual(last(h).tasks.map(({ order, ...t }) => t), original.tasks);
	assert.equal(last(h).nextId, 4);
	await ok(h, { action: "create", subject: "new", before: 1 });
	assert.deepEqual(await list(h), [3, 4, 1, 2]);
	const r = await ok(h, { ...batch(2), before: 1 });
	assert.deepEqual(ids((r.details as DisplayDetails).rows!), [5, 6]);
	assert.deepEqual(await list(h), [3, 4, 5, 6, 1, 2]);
	assert.deepEqual(seen.map(c => [c.op, c.params.before]), [["update", 1], ["create", 1], ["create", 1]]);
	assert.equal(snapshots(h.branch).length, 4);
	assert.equal(changed(h).length, 4);
	assert.deepEqual(changed(h).at(-1)!.tasks, last(h).tasks);
	assert.deepEqual(ids(last(h).tasks), [1, 2, 3, 4, 5, 6]);
	await ok(h, { action: "create", subject: "append" });
	assert.deepEqual(await list(h), [3, 4, 5, 6, 1, 2, 7]);
});

test("adjacent in saved open order is a guarded noop, but a simultaneous edit still commits", async () => {
	const h = load();
	await ok(h, batch(4));
	await ok(h, { action: "delete", id: 2 });
	assert.match(text(await ok(h, place(1, 3))), /^No change/);
	assert.ok(last(h).tasks.every(t => !("order" in t)));
	await ok(h, place(4, 1));
	const seen: TodoChangeV1[] = [];
	h.emit("todo:guard", { v: 1, id: "observe", check: (c: TodoChangeV1) => { seen.push(c); } });
	assert.match(text(await ok(h, place(4, 1))), /^No change/);
	assert.equal(seen[0].noop, true);
	assert.deepEqual(seen[0].before, seen[0].after);
	await ok(h, { ...place(4, 1), subject: "changed" });
	assert.equal(last(h).tasks[3].subject, "changed");
	assert.equal(seen[1].noop, undefined);
	assert.equal(changed(h).length, 4);
	assert.equal(snapshots(h.branch).length, 4);
	assert.ok(!("order" in last(h).tasks[1]));
});

test("temporary precedence disappears; an explicit placement that looks identical survives", async () => {
	const h = load();
	await ok(h, batch(4));
	await ok(h, { ...place(3, 1), addBlockedBy: [4] });
	assert.deepEqual(await list(h), [4, 3, 1, 2]);
	await ok(h, { action: "update", id: 3, removeBlockedBy: [4] });
	assert.deepEqual(await list(h), [3, 1, 2, 4]);
	await ok(h, { action: "update", id: 1, addBlockedBy: [4] });
	assert.deepEqual(await list(h), [3, 4, 1, 2]);
	assert.match(text(await ok(h, place(4, 1))), /^Updated/);
	await ok(h, { action: "update", id: 1, removeBlockedBy: [4] });
	assert.deepEqual(await list(h), [3, 4, 1, 2]);
});

test("refuse invalid local placements, simultaneous closure and a proposed transitive prerequisite, without partial edits", async () => {
	const h = load();
	await ok(h, batch(5));
	await ok(h, { action: "update", id: 2, addBlockedBy: [1] });
	await ok(h, { action: "update", id: 4, status: "completed" });
	await ok(h, { action: "delete", id: 5 });
	for (const before of [0, -1, 1.2, 4, 5, 6, 99, "1", null]) await refused(h, { action: "create", subject: "invalid", before }, /before/i);
	for (const p of [place(3, 3), place(4, 1), place(5, 1), { ...place(3, 1), status: "completed" },
		{ ...place(3, 1), status: "deleted" }, { action: "delete", id: 1, before: 2 },
		{ action: "create", tasks: [{ subject: "invalid", before: 1 }] }]) await refused(h, p, /before/i);
	await refused(h, { ...place(3, 1), addBlockedBy: [2], owner: "wrong" }, /#3.*#2.*#1/);
	await refused(h, { action: "create", before: 1, tasks: [{ subject: "a" }, { subject: "b", blockedBy: [2] }] }, /#7.*#2.*#1/);
	await refused(h, place(2, 1), /#2.*#1/);
	await ok(h, { ...place(2, 1), removeBlockedBy: [1] });
	assert.deepEqual(await list(h, "pending"), [2, 1, 3]);
	assert.equal(last(h).nextId, 6);
	assert.equal(last(h).tasks[2].owner, undefined);
	const ambiguous = load({ branch: [checkpoint([task(1), task(1), task(3)])] });
	await ambiguous.fire("session_start");
	await refused(ambiguous, place(3, 1), /ambiguous/);
	await refused(ambiguous, place(1, 3), /ambiguous/);
});

test("check, namespace, guard, abort and append refusals keep the previous live and persisted list", async () => {
	let fail = false;
	const h = load({ failAppend: () => fail });
	await ok(h, { action: "create", tasks: [{ subject: "a" }, { subject: "b", metadata: { team: 1 }, check: { commands: ["npm test"] } }] });
	await ok(h, { action: "update", id: 2, status: "in_progress" });
	const before = structuredClone(last(h));
	await refused(h, { ...place(2, 1), check: { commands: ["npm run check"] } }, /locked/);
	h.emit("todo:namespace", { v: 1, ns: "team", validate: () => "frozen" });
	await refused(h, place(2, 1), /frozen/);
	// The batch changes an existing task's rank, so its namespace can refuse the entire create too.
	await refused(h, { ...batch(2), before: 1 }, /frozen/);
	h.emit("todo:namespace", { v: 1, ns: "team", validate: () => undefined });
	const controller = new AbortController();
	h.emit("todo:guard", { v: 1, id: "owner", check: (c: TodoChangeV1) => {
		if (c.after[1].owner !== c.before[1].owner) return "owner locked";
		if (c.params.subject === "interrupt") controller.abort();
	} });
	await refused(h, { ...place(2, 1), owner: "wrong" }, /owner locked/);
	assert.match(text(await h.call({ action: "create", before: 1, subject: "interrupt" }, controller.signal)), /aborted/);
	fail = true;
	await refused(h, place(2, 1), /disk full/);
	assert.deepEqual(await list(h), [1, 2]);
	assert.deepEqual(last(h), before);
	assert.equal(changed(h).length, 2);
});

test("a running child's owner, launch, waits, check and evidence survive; moving again after its end never charges twice", async ctx => {
	const h = load({ sessionId: "aabbccdd-order" });
	await ok(h, batch(2));
	await ok(h, { action: "update", id: 2, status: "in_progress", waitsOn: "CI", points: 7,
		check: { verdicts: [{ kind: "review", text: "approved" }] }, evidence: [{ command: "build", result: "pass" }] });
	await ok(h, { action: "update", id: 2, metadata: { boundBranch: { repo: process.cwd(), ref: "feat/todo-order" } } });
	await refused(h, { ...place(2, 1), metadata: { boundBranch: null } }, /binding|boundBranch/);
	const item = "aabbccdd#2", sessionFile = join(temp(ctx), "worker.jsonl");
	const event = { toolName: "subagent", toolCallId: "worker", input: { item } };
	const details = { status: "started", id: "run-2", name: "worker", item, sessionFile };
	await h.fire("tool_call", event);
	await h.fire("tool_result", { ...event, content: [], details, isError: false });
	const before = structuredClone(last(h).tasks[1]);
	assert.equal(before.owner, "worker");
	await ok(h, place(2, 1));
	assert.deepEqual(await list(h), [2, 1]);
	const { order, ...same } = last(h).tasks[1];
	assert.deepEqual(same, before);
	await h.fire("message_end", { message: { role: "custom", customType: "subagent_result", content: "done", display: true,
		details: { item, name: "worker", sessionFile, exitCode: 0, elapsed: 7 } } });
	const spent = structuredClone(last(h).tasks[1].metadata);
	assert.match(JSON.stringify(spent), /"ms":7000/);
	await ok(h, place(1, 2));
	await ok(h, place(2, 1));
	assert.deepEqual(last(h).tasks[1].metadata, spent);
	assert.equal(last(h).nextId, 3);
});

test("saved-order traversal precedes filtering and display cuts, including interleaved graphs, ties and shared prerequisites", async ctx => {
	const many = Array.from({ length: 207 }, (_, i) => task(i + 1));
	Object.assign(many[201], { order: -0.5, blockedBy: [205, 204], graph: "single-loop" });
	Object.assign(many[202], { order: -0.5, blockedBy: [204], graph: "fan-out/fan-in" });
	Object.assign(many[203], { order: 8, blockedBy: [207], graph: "fan-out/fan-in" });
	Object.assign(many[204], { order: 9, blockedBy: [207], graph: "single-loop" });
	Object.assign(many[206], { metadata: { waitsOn: "QA" } });
	const h = load({ branch: [checkpoint(many)] });
	await h.fire("session_start");
	const expected = [207, 204, 205, 202, 203, ...ids(many.slice(0, 201)), 206];
	assert.deepEqual(await list(h), expected);
	assert.deepEqual(ids(planView(many).ordered), expected);
	const old = process.env.XDG_CONFIG_HOME;
	process.env.XDG_CONFIG_HOME = temp(ctx);
	ctx.after(() => { if (old === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = old; });
	const overlay = new TodoOverlay();
	ctx.after(() => overlay.dispose());
	setActiveRenderSession(h.sessionId);
	const theme = { fg: (_c: string, s: string) => s, strikethrough: (s: string) => s } as Theme;
	let render!: (width: number) => string[];
	overlay.setUICtx({ theme, getToolsExpanded: () => false,
		setWidget: (_: string, make?: (tui: object, look: Theme) => { render: typeof render }) => {
			if (make) render = make({ mode: "regular", requestRender() {} }, theme).render;
		},
	} as unknown as ExtensionUIContext);
	overlay.update();
	const shown = () => [...render(120).join("\n").matchAll(/task-(\d+)/g)].map(m => Number(m[1]));
	assert.deepEqual(shown(), expected.slice(0, 3));
	overlay.cycleView();
	assert.deepEqual(shown().slice(0, 5), expected.slice(0, 5));
	await ok(h, { action: "update", id: 204, status: "in_progress" });
	assert.deepEqual(await list(h, "pending"), expected.filter(id => id !== 204));
});

test("long chains are iterative for precedence, edits and refusals; historical cycles lose no rows", async () => {
	const n = 15_000;
	const chain = Array.from({ length: n }, (_, i) => task(i + 1, i + 1 < n ? { blockedBy: [i + 2] } : {}));
	const h = load({ branch: [checkpoint([...chain, task(n + 1)])] });
	await h.fire("session_start");
	await ok(h, { ...place(n + 1, 2), addBlockedBy: [n] });
	const order = ids(planView(last(h).tasks).ordered);
	assert.deepEqual(order.slice(0, 3), [n, n - 1, n - 2]);
	assert.deepEqual(order.slice(-2), [1, n + 1]);
	await refused(h, place(1, n), /#1.*#15000/);
	const cyclic = [task(1, { blockedBy: [2] }), task(2, { blockedBy: [1] }), { ...task(3), order: -1 }];
	assert.deepEqual(ids(planView(cyclic).ordered).sort((a, b) => a - b), [1, 2, 3]);
});

test("repeat insertion into one gap stays exact and stable", async () => {
	const h = load();
	await ok(h, batch(2));
	for (let i = 3; i <= 85; i++) await ok(h, { action: "create", subject: `task-${i}`, before: 2 });
	const rows = last(h).tasks;
	assert.deepEqual(await list(h), [1, ...ids(rows.slice(2)), 2]);
	assert.ok(rows.every(t => t.order === undefined || Number.isSafeInteger(t.order)));
});

test("public schemas accept finite positions, not a caller-supplied rank; pre-order schema can read new snapshots", () => {
	const input = TodoParamsSchema.properties;
	assert.ok("before" in input && !("order" in input));
	const snapshot = (order: unknown) => checkpoint([{ ...task(1), order } as Task]).data;
	for (const value of [Infinity, -Infinity, NaN, null, "1"]) assert.equal(isSnapshotV1(snapshot(value)), false);
	assert.equal(isSnapshotV1(snapshot(-0.25)), true);
	const legacy = structuredClone(TODO_V1_SCHEMA) as { $defs: { task: { properties: Record<string, unknown> } } };
	delete legacy.$defs.task.properties.order;
	assert.equal(Compile(legacy as never).Check(snapshot(1)), true);
});

test("replay checkpoints, deltas, an old append, compaction, reload and divergent branches without moving records", async () => {
	const manager = SessionManager.inMemory(), h = load({ manager });
	await ok(h, batch(8));
	await ok(h, place(3, 1));
	const fork = manager.getLeafId()!;
	assert.equal(replayLedger(manager.getBranch())!.depth, 0);
	const checkpointOrder = [3, 1, 2, 4, 5, 6, 7, 8];
	await ok(h, place(8, 7));
	const head = replayLedger(manager.getBranch())!;
	assert.ok(head.depth > 0);
	assert.deepEqual(ids(head.snapshot.tasks), [1, 2, 3, 4, 5, 6, 7, 8]);
	const ignoringOrder = JSON.parse(JSON.stringify(manager.getBranch(), (key, value) => key === "order" ? undefined : value));
	assert.deepEqual(replayLedger(ignoringOrder)!.snapshot.tasks, head.snapshot.tasks.map(({ order, ...t }) => t));
	const left = manager.appendCustomEntry("todo/delta-v1", { v: 1, sessionId: h.sessionId, base: head.id, nextId: 10, changes: [task(9)] });
	await h.fire("session_compact");
	const leftOrder = [3, 1, 2, 4, 5, 6, 8, 7, 9];
	assert.deepEqual(await list(h), leftOrder);
	manager.branch(fork);
	await h.fire("session_tree");
	assert.deepEqual(await list(h), checkpointOrder);
	await ok(h, place(2, 3));
	const right = manager.getLeafId()!;
	manager.branch(left);
	await h.fire("session_tree");
	assert.deepEqual(await list(h), leftOrder);
	manager.branch(right);
	const restarted = load({ manager });
	await restarted.fire("session_start");
	assert.deepEqual(await list(restarted), [2, 3, 1, 4, 5, 6, 7, 8]);
});

test("switching branches during approval cannot transplant a placement", async () => {
	const manager = SessionManager.inMemory(), h = load({ manager });
	await ok(h, batch(3));
	const root = manager.getLeafId()!;
	await ok(h, place(3, 1));
	h.emit("todo:guard", { v: 1, id: "switch", check: async () => { manager.branch(root); await h.fire("session_tree"); } });
	const result = await h.call(place(2, 3));
	assert.equal(result.isError, true);
	assert.equal(manager.getLeafId(), root);
	assert.deepEqual(await list(h), [1, 2, 3]);
});

test("copy retains order; stale moves fail; append resets source ranks and retry never duplicates the batch", async ctx => {
	const old = process.env.PI_CODING_AGENT_DIR;
	const cwd = temp(ctx);
	process.env.PI_CODING_AGENT_DIR = cwd;
	ctx.after(() => { if (old === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = old; });
	const from = loadMove({ cwd }), dest = loadMove({ cwd });
	ctx.after(async () => { await from.fire("session_shutdown"); await dest.fire("session_shutdown"); });
	await from.fire("session_start");
	await dest.fire("session_start");
	await ok(from, batch(3));
	const req = { v: 1, sessionId: from.sessionId, expected: last(from).tasks, to: dest.sessionId, ids: [3, 1, 2], out: undefined as Promise<unknown> | undefined };
	await ok(from, place(3, 1));
	from.emit("todo:move", req);
	assert.match(JSON.stringify(await req.out), /stale todo snapshot/);
	writeFileSync(join(cwd, "copy.json"), JSON.stringify(last(from)));
	const copy = load({ cwd });
	await ok(copy, { action: "import", path: "copy.json" });
	assert.deepEqual(await list(copy), [3, 1, 2]);
	const moved = await ok(from, { action: "move", ids: req.ids, to: dest.sessionId });
	await refused(from, { action: "create", before: 1, subject: "late" }, /moved/);
	await ok(dest, batch(2));
	await ok(dest, place(2, 1));
	await ok(dest, { action: "create", subject: "unranked" });
	const append = { action: "import", append: true, path: (moved.details as DisplayDetails).movePath };
	await ok(dest, append);
	const count = changed(dest).length;
	await ok(dest, append);
	assert.equal(changed(dest).length, count);
	assert.deepEqual(await list(dest), [2, 1, 3, 4, 5, 6]);
	assert.deepEqual(last(dest).tasks.slice(3).map(t => t.uid), req.expected.map(t => t.uid));
});

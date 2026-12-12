import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type Theme } from "@earendil-works/pi-coding-agent";
import { advanceLedger, encodeLedger, MAX_CHAIN_BYTES, replayLedger, type LedgerHead } from "../src/ledger/delta.ts";
import type { TodoSnapshotV1 } from "../src/ledger/contract.ts";
import { latestSnapshot, readSessionLedger, TAIL_LIMIT } from "../src/ledger/session-tail.ts";
import { isDeltaV1 } from "../src/ledger/schema.ts";
import { parentTask } from "../src/ledger/parent-link.ts";
import { replayFromBranch } from "../src/state/replay.ts";
import { renderTodoResult } from "../src/view/format.ts";
import type { Task } from "../src/tool/types.ts";
import { load, text } from "./harness.ts";

const seed = [
	{ subject: "first", metadata: { opaque: "not-for-display" } },
	{ subject: "unrelated", description: "x".repeat(4096) },
];

test("real todo writes at most 31 deltas per checkpoint, naming the preceding ledger entry, not Pi's leaf", async () => {
	const manager = SessionManager.inMemory();
	const h = load({ manager });
	await h.fire("session_start");
	assert.match(text(await h.call({ action: "create", tasks: seed })), /Created #2/);
	let base = manager.getLeafId();
	for (let i = 1; i <= 33; i++) {
		manager.appendCustomEntry("other", { i });
		const result = await h.call({ action: "update", id: 1, subject: `revision ${i}` });
		assert.match(text(result), /Updated #1/);
		const entry = manager.getLeafEntry();
		assert.ok(entry?.type === "custom");
		assert.equal(entry.customType, i === 32 ? "todo/v1" : "todo/delta-v1");
		const { tasks } = h.events("todo:changed").at(-1) as { tasks: unknown[] };
		assert.equal(tasks.length, 2);
		if (i !== 32) assert.deepEqual(entry.data, { v: 1, base, sessionId: h.sessionId, changes: [tasks[0]], nextId: 3 });
		assert.deepEqual(replayFromBranch(h.ctx), { tasks, nextId: 3 });
		base = entry.id;
	}
	await h.call({ action: "clear" });
	assert.equal((manager.getLeafEntry() as { customType: string }).customType, "todo/v1");
});

test("storage v2 readers ignore a 32nd consecutive delta until a valid checkpoint resets the chain", () => {
	const manager = SessionManager.inMemory();
	const task = (subject: string) => ({ id: 1, status: "pending", subject });
	const checkpoint = (subject: string) => manager.appendCustomEntry("todo/v1", { v: 1, sessionId: "s", tasks: [task(subject)], nextId: 2 });
	const delta = (base: string, subject: string) => manager.appendCustomEntry("todo/delta-v1", {
		v: 1, base, changes: [task(subject)], nextId: 2, sessionId: "s",
	});
	let base = checkpoint("start");
	for (let i = 1; i <= 31; i++) base = delta(base, `change ${i}`);
	const last = replayLedger(manager.getBranch());
	assert.equal(last?.id, base);
	assert.equal(last?.snapshot.tasks[0].subject, "change 31");
	const excess = delta(base, "change 32");
	assert.equal(advanceLedger(last, manager.getLeafEntry()), last);
	delta(excess, "depends on rejected change");
	manager.appendCustomEntry("todo/v1", { v: 1, tasks: null });
	delta(base, "still too deep");
	assert.deepEqual(replayLedger(manager.getBranch()), last);
	const reset = checkpoint("restored");
	assert.equal(replayLedger(manager.getBranch())?.depth, 0);
	delta(reset, "next change");
	assert.equal(replayFromBranch({ sessionManager: manager }).tasks[0].subject, "next change");
});

test("tool results are display-only, not replay sources or copies of arguments or unrelated tasks", async () => {
	const h = load({ manager: SessionManager.inMemory() });
	for (const input of [
		{ action: "create", tasks: seed }, { action: "get", id: 1 }, { action: "list" },
		{ action: "update", id: 1, metadata: { extra: "not-for-display" } },
		{ action: "delete", id: 1 }, { action: "update", id: 99, subject: "no" },
	]) {
		const result = await h.call(input);
		const details = JSON.stringify(result.details);
		assert.doesNotMatch(details, /not-for-display|xxxx|"params"|"nextId"/);
		if (input.id) assert.doesNotMatch(details, /unrelated/);
	}
	const messages = h.branch.filter((e) => (e as { type: string }).type === "message");
	assert.deepEqual(replayFromBranch({ sessionManager: { getBranch: () => messages } }), { tasks: [], nextId: 1 });
});

test("replay replaces tasks and headers atomically, skips a broken chain and never drops unrelated tasks", () => {
	const prior = { id: 1, subject: "old", status: "pending", owner: "Sam" };
	const untouched = { id: 2, subject: "same", status: "completed" };
	const one = { id: 1, subject: "new", status: "pending" };
	const appended = { id: 3, subject: "next", status: "pending" };
	const start = { type: "custom", customType: "todo/v1", id: "a", data: { v: 1, tasks: [prior, untouched], nextId: 3, parent: { session: "/tmp/p", item: "uid" } } };
	const delta = (id: string, base: string, changes: unknown[]) => ({ type: "custom", customType: "todo/delta-v1", id, data: { v: 1, base, changes, nextId: 4, sessionId: "s" } });
	const entries = [start, delta("b", "a", [appended, one]), delta("c", "b", [prior, { ...untouched, points: 11 }]),
		delta("d", "c", [prior]), delta("e", "a", [prior]), delta("f", "b", [prior, prior])];
	assert.deepEqual(replayFromBranch({ sessionManager: { getBranch: () => entries } }), { tasks: [one, untouched, appended], nextId: 4 });
	assert.equal(replayLedger(entries)?.id, "b");
	assert.equal(replayLedger(entries.slice(1)), undefined);
	assert.equal(replayLedger([...entries, delta("g", "b", [prior])])?.id, "g", "a valid record still names b");
});

test("every accepted record matches the full snapshot after JSON round trip (seed 1984)", () => {
	let head: LedgerHead | undefined;
	let n = 1984;
	const random = (limit: number) => ((n = (Math.imul(n, 1664525) + 1013904223) >>> 0) % limit);
	const entries: unknown[] = [];
	let tasks: Task[] = [];
	for (let i = 0; i < 160; i++) {
		tasks = structuredClone(tasks);
		if (!tasks.length || !random(4)) tasks.push({ id: i + 1, status: "pending", subject: `製程${i}\n\"` });
		else if (i % 37 === 0) tasks.reverse();
		else if (i % 43 === 0) tasks.pop();
		else {
			const task = tasks[random(tasks.length)];
			task.subject = `${i}\t測試`;
			if (random(2)) task.metadata = { extra: ["\u0000", "\\", "🌟", 42], waitsOn: "review" };
			else delete task.metadata;
		}
		const nextId = 1 + Math.max(0, ...tasks.map(t => t.id));
		const snapshot: TodoSnapshotV1 = { v: 1, sessionId: "s", tasks, nextId, ...(i % 3 && { parent: { session: "/p/資料", item: "it" } }) };
		const encoded = encodeLedger(snapshot, head);
		if (encoded.customType === "todo/delta-v1") {
			assert.ok(isDeltaV1(encoded.data));
			assert.ok(Buffer.byteLength(JSON.stringify(encoded)) < Buffer.byteLength(JSON.stringify({ customType: "todo/v1", data: snapshot })));
		}
		const entry = JSON.parse(JSON.stringify({ type: "custom", id: `e${i}`, ...encoded }));
		entries.push(entry);
		head = advanceLedger(head, entry);
		assert.deepEqual(head?.snapshot, snapshot, `step ${i}`);
		assert.deepEqual(replayLedger(entries), head, `reverse replay step ${i}`);
	}
});

test("skip invalid headers, invalid tasks and missing bases without changing the last valid state", () => {
	const task = { id: 1, subject: "kept", status: "pending" };
	const checkpoint = { type: "custom", id: "old", customType: "todo/v1", data: { v: 1, tasks: [task], nextId: 2 } };
	const delta = { type: "custom", id: "new", customType: "todo/delta-v1", data: { v: 1, base: "old", sessionId: "s", changes: [], nextId: 2 } };
	for (const bad of [{ v: 2 }, { base: "" }, { base: "other" }, { sessionId: "" }, { parent: null }, { nextId: 0 }, { nextId: 1 },
		{ changes: [null] }, { changes: [task, task] }, { receivedMoves: ["bad"] }, { changes: [{ ...task, metadata: [] }] }]) {
		assert.equal(replayLedger([checkpoint, { ...delta, data: { ...delta.data, ...bad } }])?.id, "old", JSON.stringify(bad));
	}
	assert.equal(replayLedger([checkpoint, { ...delta, id: undefined }])?.id, "old");
	const head = replayLedger([checkpoint, delta]);
	assert.equal(head?.id, "new");
	const guarded = { ...checkpoint, get data(): never { throw Error("old history scanned"); } };
	assert.deepEqual(replayLedger([guarded, checkpoint, delta]), head);
});

test("a restored fork starts with a checkpoint and keeps the active branch on tree navigation", async () => {
	const manager = SessionManager.inMemory();
	const h = load({ manager });
	const initial = manager.appendCustomEntry("todo/v1", { v: 1, sessionId: "source", tasks: [{ id: 1, status: "pending", subject: "inherited" }], nextId: 2 });
	await h.fire("session_start");
	await h.call({ action: "create", subject: "left" });
	assert.equal(replayLedger(manager.getBranch())?.depth, 0);
	await h.call({ action: "update", id: 1, subject: "changed" });
	const left = manager.getLeafId()!;
	assert.equal(replayLedger(manager.getBranch())?.depth, 1);
	manager.branch(initial);
	await h.fire("session_tree");
	await h.call({ action: "create", subject: "right" });
	assert.deepEqual(replayFromBranch(h.ctx).tasks.map(t => t.subject), ["inherited", "right"]);
	manager.branch(left);
	await h.fire("session_tree");
	await h.call({ action: "update", id: 2, subject: "left again" });
	const latest = manager.getLeafEntry();
	assert.ok(latest?.type === "custom" && latest.customType === "todo/delta-v1");
	assert.equal((latest.data as { base: string }).base, left);
	assert.deepEqual(replayFromBranch(h.ctx).tasks.map(t => t.subject), ["changed", "left again"]);
});

test("guard input is complete, and an uncertain base at the end of an async guard forces a checkpoint", async () => {
	const manager = SessionManager.inMemory();
	const h = load({ manager });
	await h.call({ action: "create", tasks: seed });
	const entry = manager.getLeafEntry();
	assert.ok(entry?.type === "custom");
	let observed: unknown;
	h.emit("todo:guard", { v: 1, id: "branch", check: async (change: { before: Task[]; after: Task[] }) => {
		observed = [change.before.map(t => t.subject), change.after.map(t => t.subject)];
		await Promise.resolve();
		manager.resetLeaf();
		manager.appendCustomEntry("todo/v1", structuredClone(entry.data));
	} });
	assert.match(text(await h.call({ action: "update", id: 1, subject: "done" })), /Updated/);
	assert.deepEqual(observed, [["first", "unrelated"], ["done", "unrelated"]]);
	assert.equal(replayLedger(manager.getBranch())?.depth, 0);
	assert.deepEqual(replayFromBranch(h.ctx).tasks.map(t => t.subject), ["done", "unrelated"]);
});

test("a branch switch during approval uses a checkpoint for the approved proposal, not a new refusal or a cross-branch delta", async () => {
	const manager = SessionManager.inMemory();
	const h = load({ manager });
	await h.call({ action: "create", tasks: seed });
	h.emit("todo:guard", { v: 1, id: "switch", check: async () => {
		manager.resetLeaf();
		manager.appendCustomEntry("todo/v1", { v: 1, tasks: [{ id: 1, subject: "different", status: "pending" }], nextId: 2 });
		await h.fire("session_tree");
	} });
	const result = await h.call({ action: "update", id: 1, subject: "approved" });
	assert.match(text(result), /Updated #1/);
	assert.equal(replayLedger(manager.getBranch())?.depth, 0);
	assert.deepEqual(replayFromBranch(h.ctx).tasks.map(t => t.subject), ["approved", "unrelated"]);
});

test("a no-op preserves the delta base across an unrelated append during the next guard", async () => {
	const manager = SessionManager.inMemory();
	const h = load({ manager });
	await h.call({ action: "create", tasks: seed });
	const base = manager.getLeafId();
	assert.match(text(await h.call({ action: "update", id: 1, subject: "first" })), /No change/);
	h.emit("todo:guard", { v: 1, id: "parallel", check: async () => {
		await Promise.resolve();
		manager.appendCustomEntry("other", { parallel: true });
	} });
	assert.match(text(await h.call({ action: "update", id: 1, subject: "changed" })), /Updated #1/);
	const latest = manager.getLeafEntry();
	assert.ok(latest?.type === "custom" && latest.customType === "todo/delta-v1");
	assert.equal((latest.data as { base: string }).base, base);
	assert.equal(replayFromBranch(h.ctx).tasks[0].subject, "changed");
});

test("a child reads a parent through large intervening output and trailing output that leaves only the delta in the search window", async t => {
	const dir = mkdtempSync(join(tmpdir(), "ledger-parent-span-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const manager = SessionManager.create(dir, dir);
	const output = (count: number) => {
		for (let i = 0; i < count; i++) manager.appendMessage({ role: "user", content: "x".repeat(1024 * 1024), timestamp: Date.now() });
	};
	output(1);
	const h = load({ manager });
	await h.call({ action: "create", tasks: seed });
	const item = replayFromBranch(h.ctx).tasks[0].uid!;
	const link = { session: manager.getSessionFile()!, item };
	output(4);
	await h.call({ action: "update", id: 2, subject: "other edited" });
	output(13);
	await h.call({ action: "update", id: 1, status: "in_progress" });
	const inProgress = parentTask(link);
	assert.ok("task" in inProgress && inProgress.task.status === "in_progress", JSON.stringify(inProgress));
	assert.equal(replayLedger(manager.getBranch())?.depth, 0);
	output(2);
	await h.call({ action: "update", id: 1, subject: "latest" });
	assert.equal(replayLedger(manager.getBranch())?.depth, 1);
	output(15);
	const trailing = parentTask(link);
	assert.ok("task" in trailing && trailing.task.subject === "latest", JSON.stringify(trailing));
	output(2);
	assert.equal(latestSnapshot(link.session), undefined, "the ledger tip itself still has to fall within 16 MiB");
	await h.fire("session_shutdown");
});

test("a launch, synchronous spend, later list and reload see the same tasks across deltas", async () => {
	const manager = SessionManager.inMemory();
	const h = load({ manager });
	await h.fire("session_start");
	await h.call({ action: "create", tasks: seed });
	const item = replayFromBranch(h.ctx).tasks[0].uid!;
	await h.fire("tool_result", { toolName: "subagent", toolCallId: "a", input: { item }, content: [],
		details: { item, status: "started", name: "reader", id: "r" } });
	assert.equal(replayLedger(manager.getBranch())?.depth, 1);
	h.emit("subagent:run-end", { v: 1, kind: "result", id: "r", elapsed: 12 });
	assert.equal(replayLedger(manager.getBranch())?.depth, 2);
	await h.fire("session_compact");
	const tasks = replayFromBranch(h.ctx).tasks;
	assert.equal(tasks[0].owner, "reader");
	assert.equal((tasks[0].metadata?.herdr as { spend: { ms: number } }).spend.ms, 12000);
	assert.equal(tasks[1].subject, "unrelated");
	assert.deepEqual((h.events("todo:changed").at(-1) as { tasks: Task[] }).tasks, tasks);
});

test("bounded parent, incremental child and import readers agree through branches, unrelated entries and malformed lines", async t => {
	const dir = mkdtempSync(join(tmpdir(), "delta-read-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "thesession.jsonl");
	const line = (entry: unknown) => `${JSON.stringify(entry)}\n`;
	const task = { id: 1, subject: "original", status: "pending" };
	const checkpoint = { type: "custom", id: "start", parentId: null, customType: "todo/v1", data: { v: 1, sessionId: "s", tasks: [task], nextId: 2 } };
	const data = { v: 1, base: "start", changes: [{ ...task, subject: "right" }], nextId: 2, sessionId: "s" };
	const delta = { type: "custom", id: "child", parentId: "start", customType: "todo/delta-v1", data };
	writeFileSync(file, line({ type: "session", id: "s", version: 3 }) + line(checkpoint) + line(delta));
	const check = async (subject: string) => {
		assert.equal(latestSnapshot(file)?.tasks[0].subject, subject);
		const child = readSessionLedger(file);
		assert.ok(typeof child !== "string", String(child));
		assert.equal(child.snapshot?.tasks[0].subject, subject);
		const h = load();
		assert.equal(text(await h.call({ action: "import", session: file })), "Imported 1 tasks");
		assert.equal(replayFromBranch(h.ctx).tasks[0].subject, subject);
	};
	await check("right");
	appendFileSync(file, line({ ...delta, id: "sibling", data: { ...data, changes: [{ ...task, subject: "left" }] } }));
	await check("left");
	appendFileSync(file, line({ type: "message", id: "msg", parentId: "child", message: { content: "大".repeat(100000) } })
		+ "not JSON\nnull\n" + line({ ...delta, id: "wrong", parentId: "msg", data: { ...data, base: "sibling", changes: [{ ...task, subject: "bad" }] } }));
	await check("right");
	appendFileSync(file, line({ type: "message", id: "big", parentId: "wrong", content: "a".repeat(TAIL_LIMIT + MAX_CHAIN_BYTES) })
		+ line({ ...delta, id: "orphan", parentId: "big", data: { ...data, base: "child" } }));
	assert.equal(latestSnapshot(file), undefined, "the parent read never goes outside the tail budget");
});

test("new and legacy cards agree on wait labels, filtered lists, errors and batch subjects after serialization", async () => {
	const h = load();
	const theme = { fg: (color: string, s: string) => `${color}:${s}` } as Theme;
	const render = (details: unknown) => renderTodoResult({ details }, theme).render(180);
	for (const params of [
		{ action: "create", tasks: [{ subject: "one", waitsOn: "QA" }, { subject: "two" }] },
		{ action: "update", id: 2, status: "in_progress" }, { action: "get", id: 1 }, { action: "list", status: "pending" },
		{ action: "delete", id: 1 }, { action: "list" }, { action: "list", includeDeleted: true },
		{ action: "get", id: 99 }, { action: "clear" },
	]) {
		const { details } = await h.call(params);
		const legacy = { ...replayFromBranch(h.ctx), action: params.action, params, error: (details as { error?: string }).error };
		assert.deepEqual(render(JSON.parse(JSON.stringify(details))), render(legacy), params.action);
	}
	const legacy = { tasks: [{ id: 1, status: "pending", subject: "prior" }], nextId: 2 };
	const message = (details: unknown) => ({ type: "message", message: { role: "toolResult", toolName: "todo", details } });
	const branch = [message(legacy), message({ partial: true, tasks: [], nextId: 1 })];
	assert.deepEqual(replayFromBranch({ sessionManager: { getBranch: () => branch } }), legacy);
});

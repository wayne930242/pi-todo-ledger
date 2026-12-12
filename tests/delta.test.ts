import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { replayFromBranch } from "../src/state/replay.ts";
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
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { type JsonObject, validateToolArguments } from "@earendil-works/pi-ai";
import { load, snapshots, text } from "./harness.ts";

test("update appends a paragraph to the saved description, including after replay", async () => {
	const h = load();
	await h.call({ action: "create", subject: "Port", description: "first" });
	const update = { action: "update", id: 1, append: true, description: "second" };
	const result = await h.call(update);
	assert.equal(snapshots(h.branch).at(-1)!.tasks[0].description, "first\n\nsecond");
	assert.match(text(result), /added to the description/);
	const resumed = load({ branch: h.branch, sessionId: h.sessionId });
	await resumed.fire("session_start");
	await resumed.call({ ...update, description: "third" });
	assert.equal(snapshots(h.branch).at(-1)!.tasks[0].description, "first\n\nsecond\n\nthird");
	await resumed.call({ action: "update", id: 1, description: "first\n" });
	await resumed.call({ ...update, description: "\nsecond" });
	assert.equal(snapshots(h.branch).at(-1)!.tasks[0].description, "first\n\nsecond");
	await resumed.call({ action: "update", id: 1, description: "" });
	await resumed.call(update);
	assert.equal(snapshots(h.branch).at(-1)!.tasks[0].description, "second");
	const replace = await resumed.call({ action: "update", id: 1, description: "replacement" });
	assert.doesNotMatch(text(replace), /added to the description/);
	assert.equal(snapshots(h.branch).at(-1)!.tasks[0].description, "replacement");
	assert.match(text(await h.call({ action: "help", topic: "update" })), /append:true.*description/);
});

test("append needs text even when another change would succeed", async () => {
	const h = load();
	await h.call({ action: "create", subject: "Port", description: "keep" });
	for (const description of [undefined, null, "", "   "]) {
		const result = await h.call({ action: "update", id: 1, append: true, description, owner: "new" });
		assert.match(text(result), /^Error: .*append.*description.*$/);
		assert.equal(result.isError, true);
	}
	assert.equal(snapshots(h.branch).length, 1);
	assert.equal(h.events("todo:changed").length, 1);
});

const badCalls: Array<[string, Record<string, unknown>]> = [
	["status", { action: "create", subject: "x", status: "in_progress" }],
	["append", { action: "create", subject: "x", append: true }],
	["owner", { action: "create", tasks: [{ subject: "x" }], owner: "a" }],
	["tasks[1].append", { action: "create", tasks: [{ subject: "x" }, { subject: "y", append: true }] }],
	["blockedBy", { action: "update", id: 1, owner: "new", blockedBy: [2] }],
	["descripton", { action: "update", id: 1, owner: "new", descripton: "typo" }],
	["id", { action: "list", id: 1 }],
	["includeDeleted", { action: "get", id: 1, includeDeleted: true }],
	["metadata", { action: "delete", id: 1, metadata: { note: "x" } }],
	["ids", { action: "clear", ids: [1] }],
	["dropBlockers", { action: "import", path: "x", append: true, dropBlockers: true }],
	["append", { action: "move", ids: [1], to: "other", append: true }],
	["subject", { action: "help", topic: "update", subject: "x" }],
];
for (const [field, params] of badCalls) test(`${params.action} refuses ${field} before guards, transfers and writes`, async () => {
	const h = load();
	await h.call({ action: "create", subject: "kept" });
	let guards = 0;
	h.emit("todo:guard", { v: 1, id: "count", check: () => { guards++; } });
	const result = await h.call(params);
	assert.ok(text(result).startsWith("Error:") && text(result).includes(field), text(result));
	assert.equal(result.isError, true);
	assert.equal(guards, 0);
	assert.equal(snapshots(h.branch).length, 1);
	assert.equal(h.events("todo:changed").length, 1);
});

test("irrelevant schema placeholders survive Pi validation without swallowing meaningful clears", async () => {
	const h = load();
	const tool = h.tools.get("todo")!;
	const args: JsonObject = { action: "update", id: 1, description: "", points: 0, graph: null, waitsOn: null,
		path: "", to: "", ids: [], blockedBy: [], tasks: [], dropBlockers: false, includeDeleted: false, topic: null };
	await h.call({ action: "create", subject: "x", status: "pending", tasks: [], description: "old", points: 1, graph: "single-loop", waitsOn: "review" });
	const prepared = tool.prepareArguments!(args) as JsonObject;
	const result = await h.call(validateToolArguments(tool, { type: "toolCall", id: "1", name: "todo", arguments: prepared }));
	assert.match(text(result), /^Updated/);
	const task = snapshots(h.branch).at(-1)!.tasks[0];
	assert.deepEqual([task.description, task.points, task.graph, task.metadata], ["", 0, undefined, undefined]);
	assert.match(text(await h.call({ action: "list", graph: null, waitsOn: null, before: 0, append: false, metadata: {}, points: 0 })), /#1 x/);
});

test("unused slots of a batch item do not refuse the batch, a real one still does and says what to do", async () => {
	const h = load();
	const made = await h.call({ action: "create", tasks: [{ subject: "x", status: "pending", id: null, append: false }, { subject: "y", owner: "" }] });
	assert.equal(made.isError, undefined, text(made));
	assert.deepEqual(snapshots(h.branch).at(-1)!.tasks.map(task => task.subject), ["x", "y"]);
	const started = "a new todo starts pending; update it to in_progress when you begin";
	assert.equal(text(await h.call({ action: "create", subject: "z", status: "in_progress" })), `Error: create does not take status: ${started}`);
	assert.equal(text(await h.call({ action: "create", tasks: [{ subject: "z", status: "completed" }] })), `Error: create does not take tasks[0].status: ${started}`);
	assert.equal(snapshots(h.branch).length, 1);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { type JsonObject, type JsonValue, validateToolArguments } from "@earendil-works/pi-ai";
import { load, text } from "./harness.ts";

test("todo stays direct and within 3,900 characters (was 6,670 characters)", () => {
	const tool = load().tools.get("todo")!;
	const size = tool.description.length + JSON.stringify(tool.parameters).length;
	assert.ok(size <= 3900, String(size));
	assert.match(tool.description, /monitor:<uuid>.*loop:<uuid>.*space-separated.*car:<sha>.*ticket:<id>/);
	assert.match(tool.description, /check:.*commands:.*verdicts:/);
	assert.ok((tool.promptGuidelines ?? []).join("\n").length < 600);
	assert.match(tool.description, /help/);
});

test("flow costs nothing until needed; restore it when search is missing or a skill calls it", async t => {
	const original = process.env.PI_SUBAGENT_AUTO_EXIT;
	t.after(() => {
		if (original === undefined) delete process.env.PI_SUBAGENT_AUTO_EXIT;
		else process.env.PI_SUBAGENT_AUTO_EXIT = original;
	});
	process.env.PI_SUBAGENT_AUTO_EXIT = "0";
	const activeTools = ["todo", "tool_search"];
	const tools = [{ name: "flow", exposure: "deferred" }, { name: "tool_search", exposure: "direct", reachesTools: () => "all" }];
	const h = load({ tools, activeTools });
	const flow = h.tools.get("flow")!;
	assert.equal(flow.exposure, "deferred");
	assert.ok(flow.description.length + JSON.stringify(flow.parameters).length <= 771);
	assert.ok((flow.promptGuidelines ?? []).join("\n").length < 240);
	await h.fire("before_agent_start", { prompt: "Describe the flow of data" });
	assert.deepEqual(activeTools, ["todo", "tool_search"]);
	await h.fire("before_agent_start", { prompt: '<skill name="ship">Call `flow` without arguments.</skill>' });
	assert.deepEqual(activeTools, ["todo", "tool_search", "flow"]);
	activeTools.splice(1);
	await h.fire("before_agent_start");
	assert.deepEqual(activeTools, ["todo", "tool_search"]);
	await h.fire("tool_result", { toolName: "read", input: { path: "/release/SKILL.md" }, content: [{ type: "text", text: "Use the flow tool." }] });
	assert.deepEqual(activeTools, ["todo", "tool_search", "flow"]);
	for (const path of ["rules/deploy.md", "/repo/playbooks/release.md"]) {
		activeTools.splice(2);
		await h.fire("tool_result", { toolName: "read", input: { path }, content: [{ type: "text", text: "Use the `flow` tool" }] });
		assert.ok(activeTools.includes("flow"));
	}
	tools.pop();
	activeTools.splice(1);
	await h.fire("before_agent_start");
	assert.deepEqual(activeTools, ["todo", "flow"]);
	activeTools.pop();
	const child = process.env.PI_SUBAGENT_ID;
	t.after(() => {
		if (child === undefined) delete process.env.PI_SUBAGENT_ID;
		else process.env.PI_SUBAGENT_ID = child;
	});
	process.env.PI_SUBAGENT_ID = "test-child";
	process.env.PI_SUBAGENT_AUTO_EXIT = "1";
	await h.fire("before_agent_start");
	assert.deepEqual(activeTools, ["todo"]);
});

test("misspelled waits and shell commands in runner explain the working form", async () => {
	const h = load();
	for (const [waitsOn, form] of [
		["monitor e6d8ffd0-aaa4-47f1-956f-8f16b4f1edb7", /monitor:<uuid>/],
		["car:a5ec6930ab12 AND ticket:MP-77", /space-separated.*car:<sha>.*ticket:<id>/],
	] as const) {
		assert.match(text(await h.call({ action: "create", subject: "test", waitsOn })), form);
	}
	assert.match(text(await h.call({ action: "create", subject: "test", check: { runner: "npm test" } })), /check.commands/);
	assert.deepEqual(h.events("todo:changed"), []);
});

test("help is read-only and batch checks and evidence still validate in pi", async () => {
	const h = load();
	const tool = h.tools.get("todo")!;
	const validate = (args: JsonObject) => validateToolArguments(tool, { type: "toolCall", id: "1", name: "todo", arguments: args });
	const before = h.branch.length;
	assert.match(text(await h.call(validate({ action: "help", topic: "check" }))), /reanchor/);
	assert.deepEqual(h.branch.slice(before), [{ type: "message", message: { role: "toolResult", toolName: "todo", details: undefined, isError: false } }]);
	assert.deepEqual(h.events("todo:changed"), []);
	const batch = (check: JsonValue, evidence: JsonValue) => validate({ action: "create", tasks: [{ subject: "test", check, evidence }] });
	batch({ commands: ["test"] }, [{ command: "test", result: "pass" }]);
	assert.throws(() => batch({ commands: [""] }, []));
	assert.throws(() => batch({}, [{ command: "test", result: "maybe" }]));
});

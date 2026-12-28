import assert from "node:assert/strict";
import { test } from "node:test";
import { type JsonObject, type JsonValue, validateToolArguments } from "@earendil-works/pi-ai";
import { load, text } from "./harness.ts";

test("todo stays direct and below 900 estimated tokens (was 6,670 characters)", () => {
	const tool = load().tools.get("todo")!;
	const size = tool.description.length + JSON.stringify(tool.parameters).length;
	assert.ok(size < 3600, String(size));
	assert.ok((tool.promptGuidelines ?? []).join("\n").length < 600);
	assert.match(tool.description, /help/);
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

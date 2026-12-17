import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compile } from "@earendil-works/pi-schema";
import { verificationAttemptsOn, witnessesOn } from "../src/ledger/witness.ts";
import { load } from "./harness.ts";
import { project } from "./impact-worktree.ts";

const call = (toolCallId: string, command: string, toolName = "bash") => ({ toolName, toolCallId, input: { command } });

test("preflight emits one unwrapped reservation with only matching launch authority", async (t) => {
	const { parent, child, childFile, parentFile, item, wt, start } = await project(t);
	const command = `cd ${wt} && npm test > /dev/null`;
	await parent.call({ action: "create", subject: "not served", metadata: { boundBranch: { repo: wt, ref: "feat/x" } }, check: { commands: ["npm run check"] } });
	await parent.call({ action: "update", id: 1, metadata: { herdr: { runs: [{ id: "fake", name: "fake", session: "/fake" }] } } });
	for (let i = 0; i < 2; i++) await parent.fire("tool_call", call("a", command));
	await child.fire("tool_call", call("b", `test "$(git rev-parse HEAD)" = ${start} && npm test`));
	const common = { v: 1, checkout: wt, head: start, core: "npm test", tool: "bash" };
	assert.deepEqual(parent.events("todo:attempt"), [{ ...common, session: parent.sessionId, sessionFile: parentFile, toolCallId: "a", command, serves: [{ uid: item, own: true, children: [childFile] }] }]);
	assert.deepEqual(child.events("todo:attempt"), [{ ...common, session: child.sessionId, sessionFile: childFile, toolCallId: "b", command: `test "$(git rev-parse HEAD)" = ${start} && npm test`, serves: [{ uid: item, own: false, parentFile }] }]);
	const { $defs } = JSON.parse(readFileSync(new URL("../schema/todo-v1.schema.json", import.meta.url), "utf8"));
	const schema = compile({ $ref: "#/$defs/attemptEvent", $defs });
	for (const event of [...parent.events("todo:attempt"), ...child.events("todo:attempt")]) assert.deepEqual(schema.errors(event), []);
});

test("blocked sibling ends unknown before the owner's monitor starts", async (t) => {
	const { child, wt } = await project(t);
	const command = `cd ${wt} && npm test`;
	const owner = call("owner", command, "MonitorCreate"), blocked = call("blocked", command, "MonitorCreate");
	for (const ev of [owner, blocked]) await child.fire("tool_call", ev);
	await child.fire("tool_execution_end", { ...blocked, isError: true });
	assert.deepEqual(verificationAttemptsOn(child.ctx).map(r => r.outcome), ["unknown"]);
	child.emit("monitor:started", { monitorId: "m", command });
	await child.fire("tool_result", { ...owner, content: [], isError: false });
	await child.fire("tool_execution_end", owner);
	for (const finish of child.bus.listeners("monitor:finished")) await finish({ monitorId: "m", status: "completed", exitCode: 0 });
	await child.fire("agent_end", {});
	assert.deepEqual(verificationAttemptsOn(child.ctx).map(r => [r.toolCallId, r.outcome]), [["blocked", "unknown"], ["owner", "passed"]]);
	assert.equal(witnessesOn(child.ctx)[0].monitorId, "m");
});

test("no event for a note, wrapper, unbound, dirty or red-only capture", async (t) => {
	const { child, start, commit, git, write, wt } = await project(t, ["npm test"], {}, { new: [0] });
	const idle = load({ cwd: wt });
	await idle.fire("session_start", {});
	await idle.fire("tool_call", call("idle", "npm test"));
	await child.fire("tool_call", call("note", "npm test | head"));
	await child.fire("tool_call", call("wrapped", "export SB_HEAVY_HELD=2 SB_HEAVY_ID=aa\nnpm test"));
	write("x", "dirt");
	await child.fire("tool_call", call("dirty", "npm test"));
	commit();
	git("checkout", "-q", "--detach", start);
	await child.fire("tool_call", call("red", "npm test"));
	assert.deepEqual([...idle.events("todo:attempt"), ...child.events("todo:attempt")], []);
});

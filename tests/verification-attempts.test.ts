import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { checkFacts } from "../src/ledger/check-status.ts";
import { completionProof } from "../src/ledger/nested-view.ts";
import { getState } from "../src/state/store.ts";
import * as witness from "../src/ledger/witness.ts";
import { load, text, type Harness } from "./harness.ts";

for (const name of ["PI_SUBAGENT_PARENT_ITEM", "PI_SUBAGENT_PARENT_SESSION", "PI_SUBAGENT_SESSION", "PI_SUBAGENT_ID"]) delete process.env[name];

async function setup(t: TestContext, fresh = false) {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ledger-attempt-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd });
	git("init", "-q", "-b", "feat/x");
	writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { test: "node --test", check: "tsc" } }));
	git("add", "package.json");
	const commit = () => git("commit", "-q", "--allow-empty", "-m", "work");
	commit();
	const h = load({ cwd });
	await h.fire("session_start", {});
	const add = async (commands = ["npm test"]) => {
		const result = await h.call({ action: "create", subject: "Test", metadata: { boundBranch: { repo: cwd, ref: "feat/x" } }, check: { commands, ...(fresh ? { new: [0] } : {}) } });
		assert.equal(result.isError, undefined, text(result));
	};
	await add();
	return { h, cwd, add, commit };
}

const attempts = (h: Harness) => h.branch.filter((e) => (e as { customType?: string }).customType === "todo/attempt").map((e) => (e as { data: Record<string, unknown> }).data);
const complete = (h: Harness) => h.call({ action: "update", id: 1, status: "completed" });
const call = (toolCallId: string, command = "npm test", toolName = "bash") => ({ toolName, toolCallId, input: { command } });
async function bash(h: Harness, id: string, exit: number | null, command?: string, during?: () => void) {
	const event = call(id, command);
	await h.fire("tool_call", event);
	during?.();
	const result = { ...event, isError: !!exit, content: [{ type: "text", text: "private-output" }], structuredContent: exit === null ? {} : { exit_code: exit, output: "private-output" } };
	await h.fire("tool_result", result);
	await h.fire("tool_result", result);
}

async function facts(h: Harness, index = 0) {
	const task = getState(h.sessionId).tasks[index];
	const proof = completionProof(h.ctx, task);
	return (await checkFacts(task, proof.runs(), proof.fails()))!;
}

test("one terminal fact per call: a failure, a retry, replay, and two checks adopting one witness", async (t) => {
	const { h, add, cwd } = await setup(t);
	await add();
	await bash(h, "irrelevant", 1, "npm run check");
	await bash(h, "quoted", 1, `grep -n 'npm test' README.md | head`);
	await bash(h, "a", 2, "npm test -- private-argument");
	assert.equal((await complete(h)).isError, true);
	assert.deepEqual(attempts(h).map((a) => [a.toolCallId, a.outcome, a.exitCode]), [["a", "failed", 2]]);
	assert.doesNotMatch(JSON.stringify(attempts(h)), /npm|private|package|ledger-attempt/);
	await bash(h, "b", 0);
	await bash(h, "b", 0);
	assert.equal(witness.witnessesOn(h.ctx).length, 1);
	assert.equal(attempts(h).length, 1, "a witness is already the accounting record");
	for (const i of [0, 1]) assert.deepEqual((await facts(h, i)).green, [{ session: h.sessionId, toolCallId: "b" }]);
	await h.fire("session_shutdown", {});
	const again = load({ cwd, sessionId: h.sessionId, branch: [...h.branch, ...h.branch.slice(-1)] });
	await again.fire("session_start", {});
	await bash(again, "a", 0);
	assert.equal(witness.witnessesOn(again.ctx).some((r) => r.toolCallId === "a"), false, "a replay cannot upgrade a failure");
	assert.deepEqual(witness.verificationAttemptsOn(again.ctx).map((r) => [r.toolCallId, r.outcome, r.proof]), [["a", "failed", undefined], ["b", "passed", "green"]]);
	assert.deepEqual(witness.verificationAttemptsOn(load({ branch: again.branch }).ctx), [], "a fork owns no attempts here");
});

test("unknown exits, unprovable results and interrupted calls never buy a green or a red", async (t) => {
	const { h, cwd, commit } = await setup(t, true);
	await bash(h, "unknown", null);
	await bash(h, "moved", 0, "npm test", commit);
	const dirt = join(cwd, "untracked");
	writeFileSync(dirt, "x");
	await bash(h, "dirty", 1);
	rmSync(dirt);
	await h.fire("tool_call", call("interrupted"));
	await h.fire("agent_end", {});
	assert.deepEqual(witness.witnessesOn(h.ctx), []);
	assert.deepEqual(witness.failuresOn(h.ctx), []);
	assert.deepEqual(attempts(h).map((r) => [r.toolCallId, r.outcome]), [["unknown", "unknown"], ["moved", "unverified"], ["dirty", "failed"], ["interrupted", "unknown"]]);
	assert.equal((await complete(h)).isError, true);
	await bash(h, "red", 1);
	assert.deepEqual((await facts(h)).red, [{ session: h.sessionId, toolCallId: "red" }]);
	assert.equal(witness.verificationAttemptsOn(h.ctx).at(-1)?.proof, "red");
	assert.equal(attempts(h).length, 4);
	assert.equal((await complete(h)).isError, true);
});

test("monitor starts do not pass; stopped, unknown and failed finishes count once, as does a batch", async (t) => {
	const { h, cwd, add } = await setup(t);
	await add(["npm test", "npm run check"]);
	const command = `cd ${cwd} && npm test && npm run check`;
	for (const [id, status, exitCode] of [["1", "stopped", null], ["2", "error", 9], ["3", "completed", null], ["4", "completed", 0]] as const) {
		const event = call(`m${id}`, command, "MonitorCreate");
		await h.fire("tool_call", event);
		if (id === "2") {
			h.emit("monitor:started", { monitorId: "1", command });
			h.emit("monitor:finished", { monitorId: "1", status: "completed", exitCode: 0 });
		}
		h.emit("monitor:started", { monitorId: id, command });
		await h.fire("tool_result", { ...event, content: [], isError: false });
		await h.fire("agent_end", {});
		assert.equal(witness.witnessesOn(h.ctx).length, 0);
		for (const finish of h.bus.listeners("monitor:finished")) await finish({ monitorId: id, status, exitCode });
		h.emit("monitor:finished", { monitorId: id, status: "completed", exitCode: 0 });
	}
	assert.deepEqual(attempts(h).map((r) => [r.monitorId, r.outcome]), [["1", "cancelled"], ["2", "failed"], ["3", "unknown"]]);
	assert.equal(witness.verificationAttemptsOn(h.ctx).length, 4);
	assert.deepEqual((await facts(h, 1)).green, [0, 1].map(() => ({ session: h.sessionId, toolCallId: "m4" })));
	assert.equal((await complete(h)).isError, true, "the batch cannot serve a task lacking its second step");
});

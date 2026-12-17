import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { test, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { TodoChangedEventV1 } from "../src/ledger/contract.ts";
import { completionProof } from "../src/ledger/nested-view.ts";
import type { PhaseReport } from "../src/ledger/phase-query.ts";
import { verificationAttemptsOn } from "../src/ledger/witness.ts";
import { getState } from "../src/state/store.ts";
import { type Harness, load, text } from "./harness.ts";
import { project } from "./impact-worktree.ts";

const part = "node --test tests/a.test.js";
const analyzer = "node tools/impact.mjs";
const files = {
	".pi/ledger-impact.json": JSON.stringify({ v: 1, command: analyzer, self: ["tools/", "package.json"] }),
	"tools/impact.mjs": readFileSync(new URL("./fixtures/impact-analyzer.mjs", import.meta.url), "utf8"),
	"tests/a.test.js": "import assert from 'node:assert/strict'; assert.ok(true);",
};
const close = (h: Harness, extra = {}) => h.call({ action: "update", id: 1, status: "completed", ...extra });
const proof = (h: Harness) => completionProof(h.ctx, getState(h.sessionId).tasks[0]);

async function rotate(source: Harness) {
	const from = source.sessionId, transferId = randomUUID(), parentSession = source.ctx.sessionManager.getSessionFile()!;
	const ask = (h: Harness, op: string, to?: string) => {
		const q = { v: 1, mode: "rotate", op, from, transferId, to, out: undefined as { ok: boolean; bind?: (sm: SessionManager) => void } | undefined };
		h.emit("todo-ledger:transfer", q);
		assert.ok(q.out?.ok, JSON.stringify(q.out));
		return q.out;
	};
	const { bind } = ask(source, "prepare");
	const manager = SessionManager.create(source.ctx.cwd, dirname(parentSession));
	manager.newSession({ parentSession });
	await source.fire("session_shutdown", { reason: "new", targetSessionFile: manager.getSessionFile() });
	bind!(manager);
	const h = load({ manager, cwd: source.ctx.cwd });
	await h.fire("session_start", { reason: "new", previousSessionFile: parentSession });
	ask(h, "claim", h.sessionId);
	const receipt = () => ask(h, "receipt", h.sessionId);
	receipt();
	return { h, receipt };
}

async function setup(t: TestContext) {
	process.env.HERDR_PANE_ID = "test:p1";
	const p = await project(t, [part], files);
	const { wt, start, item } = p;
	const analyze = `${analyzer} --base ${start} --part '${part}'`;
	const phase = async (h: Harness) => {
		const q = { v: 1, session: h.sessionId, items: [item], fresh: true, renderCwd: wt, out: undefined as Promise<{ items: Record<string, PhaseReport> }> | undefined };
		h.emit("todo:phase", q);
		return (await q.out)!.items[item];
	};
	const run = async (h: Harness, cmd: string, monitorId?: string) => {
		const command = `cd ${wt} && ${cmd}`, toolCallId = randomUUID(), waitId = `monitor:${randomUUID()}`;
		const call = { toolName: monitorId ? "MonitorCreate" : "bash", toolCallId, input: { command } };
		await h.fire("tool_call", call);
		if (monitorId) h.emit("monitor:started", { monitorId, waitId, command });
		const env = { ...process.env };
		delete env.NODE_TEST_CONTEXT;
		const exitCode = spawnSync("bash", ["-c", command], { env }).status;
		assert.equal(exitCode, 0);
		await h.fire("tool_result", { ...call, isError: false, content: [], structuredContent: { exit_code: exitCode } });
		return async (target: Harness, extra = {}) => {
			const terminal = { monitorId, waitId, exitCode, status: "completed", ...extra };
			await Promise.all(target.bus.listeners("monitor:finished").map(fn => fn(terminal)));
		};
	};
	return { ...p, analyze, phase, run };
}

test("a verified successor can analyze its predecessor's exact monitor pass and retain the carry after another rotation", async t => {
	const { parent, run, commit, analyze, phase } = await setup(t);
	const finish = await run(parent, part, "1");
	const second = await rotate(parent);
	await finish(second.h);
	second.receipt();
	const [source] = proof(second.h).runs();
	assert.equal(source.impactSource, true);
	assert.deepEqual(verificationAttemptsOn(second.h.ctx).map(a => [a.session, a.toolCallId, a.proof]), [[parent.sessionId, source.toolCallId, "green"]]);
	commit();
	await run(second.h, analyze);
	assert.equal((await phase(second.h)).phase, "shown");
	const third = await rotate(second.h);
	const result = await phase(third.h);
	assert.equal(result.completable, true);
	assert.match(result.rendered!, /reused from/);
	assert.equal((await close(third.h, { subject: "different task" })).isError, true);
	const done = await close(third.h);
	assert.equal(done.isError, undefined, text(done));
	assert.match(text(done), new RegExp(`source session ${parent.sessionId.slice(0, 8)}`));
});

test("late monitor analysis is never a direct witness; failures revoke reuse even across a further rotation", async t => {
	const { parent, child, run, commit, analyze, phase } = await setup(t);
	await run(child, part);
	commit();
	const success = await run(parent, analyze, "1"), failure = await run(parent, analyze, "2");
	const second = await rotate(parent);
	await success(second.h);
	await success(second.h);
	second.receipt();
	assert.equal(proof(second.h).runs().length, 1);
	assert.equal((await phase(second.h)).completable, true);
	await failure(second.h, { status: "error", exitCode: 2 });
	await failure(second.h);
	second.receipt();
	const third = await rotate(second.h);
	assert.deepEqual((await phase(third.h)).missing.commands, [part]);
	assert.equal((await close(third.h)).isError, true);
});

test("placement after rotation keeps a child's carry on its own task and honors a late monitor failure", async t => {
	const { parent, child, item, run, commit, analyze, phase } = await setup(t);
	const { repo, ref } = getState(parent.sessionId).tasks[0].metadata!.boundBranch as { repo: string; ref: string };
	const created = await parent.call({ action: "create", subject: "same command", check: { commands: [part] }, metadata: { boundBranch: { repo, ref } } });
	assert.ok(!created.isError, text(created));
	const other = getState(parent.sessionId).tasks[1].uid!;
	await run(child, part);
	commit();
	const success = await run(parent, analyze, "1"), failure = await run(parent, analyze, "2");
	const second = await rotate(parent);
	await success(second.h);
	second.receipt();
	assert.equal((await phase(second.h)).completable, true);
	const place = async (h: Harness, id: number, before: number) => {
		const result = await h.call({ action: "update", id, before });
		assert.ok(!result.isError, text(result));
		return (h.events("todo:changed").at(-1) as TodoChangedEventV1).phases;
	};
	assert.deepEqual(await place(second.h, 2, 1), { [item]: "shown", [other]: "armed" });
	assert.equal((await close(second.h, { id: 2 })).isError, true);
	const third = await rotate(second.h);
	const tasks = getState(third.h.sessionId).tasks;
	assert.deepEqual(tasks.map(t => t.uid), [item, other]);
	assert.ok(tasks[1].order! < tasks[0].order!);
	assert.equal((await phase(third.h)).phase, "shown");
	await failure(third.h, { status: "error", exitCode: 2 });
	third.receipt();
	assert.deepEqual(await place(third.h, 1, 2), { [item]: "armed" });
	assert.deepEqual((await phase(third.h)).missing.commands, [part]);
	assert.equal((await close(third.h)).isError, true);
});

test("a stopped monitor vetoes a previous source, including a child's late impact proof", async t => {
	const { parent, child, run, commit, analyze, phase } = await setup(t);
	await run(parent, part);
	const finish = await run(parent, part, "1");
	const second = await rotate(parent);
	await finish(second.h, { status: "stopped", reason: "manual" });
	second.receipt();
	commit();
	await run(child, analyze);
	assert.equal(proof(second.h).impacts().length, 2);
	assert.deepEqual(verificationAttemptsOn(second.h.ctx).map(a => [a.session, a.outcome]), [[parent.sessionId, "cancelled"]]);
	assert.deepEqual((await phase(second.h)).missing.commands, [part]);
	assert.equal((await close(second.h)).isError, true);
});

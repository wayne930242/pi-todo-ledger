import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { getState } from "../src/state/store.ts";
import { witnessesOn } from "../src/ledger/witness.ts";
import type { PhaseReport } from "../src/ledger/phase-query.ts";
import { load, text, type Harness, type ToolResult } from "./harness.ts";
import { project } from "./impact-worktree.ts";

const [A, B, C] = ["a", "b", "c"].map(name => `node --test tests/${name}.test.js`);
const DECL = ".pi/ledger-impact.json", SCRIPT = "tools/impact.mjs", ANALYZER = `node ${SCRIPT}`;
const files: Record<string, string> = {
	[DECL]: JSON.stringify({ v: 1, command: ANALYZER, self: ["tools/", "package.json"] }),
	[SCRIPT]: readFileSync(new URL("./fixtures/impact-analyzer.mjs", import.meta.url), "utf8"),
	"src/shared.js": "export const common = 1;",
	"src/a.js": 'import { common } from "./shared.js"; export default common;',
	"src/b.js": 'import { readFileSync } from "node:fs"; export default Number(readFileSync("data/b.txt"));',
	"src/c.js": 'import { common } from "./shared.js"; export default common + 1;',
	"data/b.txt": "1",
};
for (const name of ["a", "b", "c"]) files[`tests/${name}.test.js`] = `import value from "../src/${name}.js"; import assert from "node:assert/strict"; assert.equal(value, 1);`;
const carry = (base: string, ...commands: string[]) => `${ANALYZER} --base ${base} ${commands.map(part => `--part '${part}'`).join(" ")}`;
const impacts = (h: Harness) => h.branch.filter(e => (e as { customType?: string }).customType === "todo/impact");
const complete = (h: Harness) => h.call({ action: "update", id: 1, status: "completed" });

async function setup(t: TestContext, commands = [A, B, C], check = {}, sources = files) {
	const r = await project(t, commands, sources, check);
	const { child, parent, item, wt } = r;
	const executions: string[] = [];
	const run = async (command: string, expected = 0, options: { h?: Harness; monitor?: boolean; during?: () => void; fake?: number } = {}) => {
		const h = options.h ?? child;
		const toolCallId = `call-${executions.push(command)}`;
		const input = { command: h === parent || options.monitor ? `cd ${wt} && ${command}` : command };
		const event = { toolCallId, toolName: options.monitor ? "MonitorCreate" : "bash", input };
		await h.fire("tool_call", event);
		if (options.monitor) h.emit("monitor:started", { monitorId: toolCallId, command: input.command });
		const env = { ...process.env };
		delete env.NODE_TEST_CONTEXT; // Node skips nested --test runs otherwise.
		const code = options.fake ?? spawnSync("bash", ["-c", command], { cwd: wt, env }).status;
		assert.equal(code, expected, command);
		options.during?.();
		const out = await h.fire("tool_result", { ...event, isError: !options.monitor && code !== 0, content: [], structuredContent: { exit_code: code } }) as ToolResult | undefined;
		if (options.monitor) for (const finish of h.bus.listeners("monitor:finished")) await finish({ monitorId: toolCallId, status: code ? "error" : "completed", exitCode: code });
		return out ? text(out) : "";
	};
	const phase = async () => {
		const q: { out?: Promise<{ items: Record<string, PhaseReport> }> } = {};
		Object.assign(q, { v: 1, session: parent.sessionId, items: [item], fresh: true, renderCwd: wt });
		parent.emit("todo:phase", q);
		return (await q.out)!.items[item];
	};
	return { ...r, run, executions, phase };
}

test("actual dependency analysis across authorized journals: run A B C, fix C, prove A B, rerun only C", async t => {
	const { child, parent, start, commit, run, executions, phase, write } = await setup(t, [A, B, C], { new: [2] });
	const base = commit();
	await run(A, 0, { h: parent });
	await run(B);
	await run(C, 1);
	write("src/c.js", files["src/a.js"]);
	const head = commit();
	const proof = carry(base, A, B);
	const before = await phase();
	assert.deepEqual(before.missing.commands, [A, B, C]);
	assert.ok(before.rendered?.includes(proof), before.rendered ?? "missing dispatch instructions");
	await run(proof, 0, { monitor: true });
	assert.equal(impacts(child).length, 1);
	assert.equal(witnessesOn(child.ctx).length, 1, "no extra execution for the proof");
	assert.deepEqual((await phase()).missing.commands, [C]);
	await run(C);
	assert.deepEqual(executions, [A, B, C, proof, C]);
	const after = await phase();
	assert.equal(after.phase, "shown");
	assert.equal(after.completable, true);
	assert.match(after.rendered!, new RegExp(`reused from ${base.slice(0, 7)}.*${ANALYZER}`));
	assert.equal(after.head, head);
	const done = await complete(parent);
	assert.ok(!done.isError, text(done));
	for (const fact of [A, B, C, base.slice(0, 12), "unaffected", ANALYZER, start.slice(0, 12), "call-4", child.sessionId.slice(0, 8)]) assert.ok(text(done).includes(fact), text(done));
});

test("shared import and literal data reads, no partial success, no chain", async t => {
	const { child, parent, run, commit, write, phase, start } = await setup(t, [A, B]);
	await run(A);
	await run(B);
	write("src/shared.js", "export const common = 2;");
	const middle = commit();
	await run(carry(start, A, B), 1);
	assert.equal(impacts(child).length, 0);
	await run(carry(start, B));
	assert.deepEqual((await phase()).missing.commands, [A]);
	commit();
	await run(carry(middle, B));
	assert.deepEqual((await phase()).missing.commands, [A, B]);
	write("data/b.txt", "2");
	commit();
	await run(carry(start, B), 1);
	assert.equal((await complete(parent)).isError, true);
});

test("identical trees do not clear commit-sensitive checks, unknown commands or final gates", async t => {
	const commands = [A, "git log -1", "npm run check", "sb train gate"];
	const { child, parent, start, run, commit, phase } = await setup(t, commands);
	for (const c of commands) await run(c, 0, { fake: 0 });
	commit();
	for (const c of commands.slice(1)) await run(carry(start, c), 2);
	assert.equal(impacts(child).length, 0);
	assert.deepEqual((await phase()).missing.commands, commands);
	await run(carry(start, A));
	assert.deepEqual((await phase()).missing.commands, commands.slice(1));
	assert.equal((await complete(parent)).isError, true);
});

test("no authority in a hand-written claim, a narrowed witness or an unlaunched binding", async t => {
	const { child, parent, wt, run, commit, start, phase } = await setup(t, [A]);
	await run(`${A} --help-me`, 0, { fake: 0 });
	const head = commit();
	await run(carry(start, A));
	assert.equal(impacts(child).length, 1);
	const claim = await parent.call({ action: "update", id: 1, metadata: { impact: { head, base: start, parts: [A] } }, evidence: [{ command: A, sha: head, result: "pass" }] });
	assert.ok(!claim.isError, text(claim));
	assert.deepEqual((await phase()).missing.commands, [A]);
	const h = load({ cwd: wt });
	await h.fire("session_start", {});
	await h.call({ action: "create", subject: "manual", metadata: { boundBranch: { repo: wt, ref: "feat/x" } }, check: { commands: [A] } });
	await run(A, 0, { h });
	commit();
	await run(carry(head, A), 0, { h });
	assert.equal(impacts(h).length, 0);
	assert.equal((await complete(h)).isError, true);
});

test("no declaration on the project base, even if the working branch adds one", async t => {
	const sources = { ...files };
	delete sources[DECL];
	const { child, write, start, run, commit } = await setup(t, [A], {}, sources);
	await run(A);
	write(DECL, files[DECL]);
	commit();
	assert.match(await run(carry(start, A), 0, { fake: 0 }), /declaration|ledger-impact/);
	assert.equal(impacts(child).length, 0);
});

for (const path of [DECL, SCRIPT, "package.json"]) test(`refuse a zero exit after changing ${path}`, async t => {
	const { child, parent, run, start, write, commit } = await setup(t, [A]);
	await run(A);
	write(path, path === SCRIPT ? "process.exit(0)" : path === DECL ? `${files[DECL]} ` : "{}");
	commit();
	assert.match(await run(carry(start, A), 0, { fake: 0 }), /changed|dependenc|declaration/);
	assert.equal(impacts(child).length, 0);
	assert.equal((await complete(parent)).isError, true);
});

test("the analyzer entry point must itself be tracked and covered by self", async t => {
	const sources = { ...files, [DECL]: JSON.stringify({ v: 1, command: ANALYZER, self: ["package.json"] }) };
	const { child, write, run, start, commit } = await setup(t, [A], {}, sources);
	await run(A);
	write(SCRIPT, "process.exit(0)");
	commit();
	await run(carry(start, A));
	assert.equal(impacts(child).length, 0);
});

test("an index flag hiding a changed analyzer must not manufacture a clean checkout", async t => {
	const { child, git, run, write, start, commit } = await setup(t, [A]);
	await run(A);
	commit();
	git("update-index", "--assume-unchanged", SCRIPT);
	write(SCRIPT, "process.exit(0)");
	assert.equal(git("status", "--porcelain"), "");
	await run(carry(start, A));
	assert.equal(impacts(child).length, 0);
});

test("reject merges, unrelated source and replacement objects, even with an alleged zero exit", async t => {
	const { child, start, git, run, commit } = await setup(t, [A]);
	await run(A);
	const head = commit();
	const foreign = git("commit-tree", "HEAD^{tree}", "-m", "other root");
	assert.match(await run(carry(foreign, A), 0, { fake: 0 }), /ancestor|history/);
	git("replace", head, start);
	assert.match(await run(carry(start, A), 0, { fake: 0 }), /replace|history/);
	git("replace", "-d", head);
	git("merge", "--allow-unrelated-histories", "-q", "--no-ff", foreign, "-m", "merge");
	assert.match(await run(carry(start, A), 0, { fake: 0 }), /merge|history/);
	assert.equal(impacts(child).length, 0);
});

test("dirty, moved, wrong command, wrong arguments, wrong directory and unsupported shell forms do not prove anything", async t => {
	const { child, wt, run, start, commit, write } = await setup(t, [A]);
	await run(A);
	commit();
	const proof = carry(start, A);
	write("dirty", "x");
	await run(proof);
	rmSync(join(wt, "dirty"));
	await run(proof, 0, { during: commit });
	for (const command of [proof.replace(ANALYZER, "true"), `${proof} --other`, `${proof} || true`, `cd tools && ${proof}`, carry(start, B), `${proof} --part '${A}'`, proof.replaceAll("'", '"')]) await run(command, 0, { fake: 0 });
	assert.equal(impacts(child).length, 0);
	await run(proof);
	assert.equal(impacts(child).length, 1);
});

test("a later failure vetoes an old green and an existing proof, including from a child", async t => {
	const { child, parent, run, commit, phase, start } = await setup(t, [A, B]);
	await run(A, 0, { h: parent });
	await run(B);
	await run(B, 1, { fake: 1 });
	commit();
	await run(carry(start, A, B));
	assert.deepEqual((await phase()).missing.commands, [B]);
	await run(A, 1, { fake: 1 });
	assert.deepEqual((await phase()).missing.commands, [A, B]);
	assert.doesNotMatch(text(await child.call({ action: "list" })), /reused from/);
	assert.equal((await complete(parent)).isError, true);
});

test("a failed analysis invalidates an earlier answer but can be retried for fewer commands", async t => {
	const { run, commit, phase, start } = await setup(t, [A, B]);
	await run(A);
	await run(B);
	commit();
	await run(carry(start, A, B));
	assert.equal((await phase()).completable, true);
	await run(carry(start, A, B), 2, { fake: 2 });
	assert.deepEqual((await phase()).missing.commands, [A, B]);
	await run(carry(start, A));
	assert.deepEqual((await phase()).missing.commands, [B]);
});

test("proof is not a red, reviewer verdict or direct test on the new commit", async t => {
	const { parent, start, run, commit, phase, child } = await setup(t, [A], { new: [0], verdicts: [{ kind: "review", text: "independent" }] });
	await run(A);
	commit();
	await run(carry(start, A));
	const { missing } = await phase();
	assert.deepEqual(missing.commands, []);
	assert.deepEqual(missing.red, [A]);
	assert.equal(missing.verdicts.length, 1);
	assert.equal((await complete(parent)).isError, true);
	assert.equal(witnessesOn(child.ctx).length, 1);
	assert.equal(getState(parent.sessionId).tasks[0].status, "pending");
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { load, snapshots, text, type Harness } from "./harness.ts";

// Runner checks (spec 2026-12-10-todo-anchor, Interfaces item 3, Boss decision 4): a check another runner shows, such as sb's train
// server, registered as data. The ledger derives its phase from the outcome the runner writes, at the path `result` names.

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
	}).trim();

function repo(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "ledger-runner-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const main = join(dir, "main");
	const wt = join(dir, "wt");
	execFileSync("git", ["init", "-q", "-b", "main", main]);
	writeFileSync(join(main, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
	git(main, "add", "package.json");
	git(main, "commit", "-q", "-m", "base");
	git(main, "worktree", "add", "-q", "-b", "feat/x", wt);
	const commit = (message: string) => {
		git(wt, "commit", "-q", "--allow-empty", "-m", message);
		return git(wt, "rev-parse", "HEAD");
	};
	const start = commit("planning");
	return { dir, main, wt, commit, start };
}

const RUNNER = { runner: "sb", result: "metadata.sb.result" };
const last = (h: Harness) => snapshots(h.branch).at(-1)!.tasks[0] as Record<string, unknown>;
const result = (outcome: string, extra: Record<string, unknown> = {}) => ({ sb: { result: { outcome, at: "2026-12-10T10:00:00.000Z", evidence: "train gate", ...extra } } });

async function launched(r: ReturnType<typeof repo>, start = r.start) {
	const h = load({ cwd: r.main });
	await h.call({ action: "create", subject: "Gate the train", check: RUNNER });
	const item = last(h).uid as string;
	await h.fire("tool_call", { toolName: "subagent", toolCallId: "launch", input: { item, cwd: r.wt } });
	await h.fire("tool_result", {
		toolName: "subagent", toolCallId: "launch", input: { item, cwd: r.wt },
		details: { id: "run-1", name: "worker", status: "started", item }, content: [{ type: "text", text: "started" }], isError: false,
	});
	assert.equal((last(h).metadata as { boundBranch: { start: string } }).boundBranch.start, start);
	return h;
}

test("a runner check is set as data, renders 'run by sb', and has no commands, setup or new", async () => {
	const h = load();
	const made = await h.call({ action: "create", subject: "Gate the train", check: { ...RUNNER, verdicts: [{ kind: "review", text: "car reviewed" }] } });
	assert.equal(made.isError, undefined, text(made));
	const task = last(h);
	assert.deepEqual(task.check, { ...RUNNER, verdicts: [{ kind: "review", text: "car reviewed" }] });
	assert.equal(task.anchor, "Run by sb, outcome in metadata.sb.result · Review verdict: car reviewed", "v1 readers take it as prose");
	const got = text(await h.call({ action: "get", id: 1 }));
	assert.match(got, /^Check #1 \(draft, not bound\), run by sb$/m, got);
	assert.match(got, /^ {2}result: metadata\.sb\.result: no outcome yet$/m, got);
	assert.doesNotMatch(got, /how:/, "the agent runs nothing");
	for (const [extra, why] of [
		[{ commands: ["npm test"] }, /a runner check has no commands, setup or new/],
		[{ setup: ["npm ci"] }, /a runner check has no commands, setup or new/],
		[{ result: undefined }, /runner and result go together/],
		[{ result: "check.commands" }, /result must name a path under metadata/],
		[{ runner: "Sb Server" }, /runner must be a lowercase name/],
	] as const) {
		const refused = await h.call({ action: "create", subject: "Bad", check: { ...RUNNER, ...extra } });
		assert.match(text(refused), /^Error: /, JSON.stringify(extra));
		assert.match(text(refused), why);
	}
});

test("a runner check can only read a result below its own metadata namespace, including on partial updates", async () => {
	const h = load();
	for (const path of ["metadata.mine.r", "metadata.sb", "metadata.sb2.result"]) {
		const refused = await h.call({ action: "create", subject: "Bad result path", check: { runner: "sb", result: path } });
		assert.match(text(refused), /^Error: .*metadata\.sb\./s, path);
	}
	const check = { runner: "sb", result: "metadata.sb.train.result" };
	const made = await h.call({ action: "create", subject: "Nested result path", check });
	assert.equal(made.isError, undefined, text(made));
	for (const patch of [{ runner: "other" }, { result: "metadata.mine.r" }]) {
		const refused = await h.call({ action: "update", id: 1, check: patch });
		assert.match(text(refused), /^Error: .*metadata\.(?:sb|other)\./s);
		assert.deepEqual(last(h).check, check);
	}
});

test("a runner check's phase follows the outcome at its result path: passed shows it, failed arms it, void keeps it locked", async () => {
	const h = load();
	await h.call({ action: "create", subject: "Gate the train", check: RUNNER });
	await h.call({ action: "update", id: 1, status: "in_progress" });
	const phase = async () => /^Check #1 \((\w+),/m.exec(text(await h.call({ action: "get", id: 1 })))?.[1];
	assert.equal(await phase(), "armed", "locked, no outcome yet: waiting on the runner");
	await h.call({ action: "update", id: 1, metadata: result("failed") });
	assert.equal(await phase(), "armed");
	await h.call({ action: "update", id: 1, metadata: result("void", { why: "skipped" }) });
	assert.equal(await phase(), "locked", "a void outcome never shows the check");
	await h.call({ action: "update", id: 1, metadata: result("passed") });
	assert.equal(await phase(), "shown");
	const got = text(await h.call({ action: "get", id: 1 }));
	assert.match(got, /result: metadata\.sb\.result: passed at 2026-12-10T10:00:00\.000Z/, got);
	// The todo:check probe answers for it, as for any check.
	const req: Record<string, unknown> = { v: 1, item: last(h).uid, cwd: process.cwd() };
	h.emit("todo:check", req);
	const out = req.out as { ok: boolean; phase: string; rendered: string };
	assert.equal(out.ok, true);
	assert.match(out.rendered, /run by sb/);
});

test("a bound runner check completes when the outcome passed on the bound head, not on another commit", async (t) => {
	const r = repo(t);
	const h = await launched(r);
	const head = r.commit("work");
	const refused = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(refused.isError, true);
	assert.match(text(refused), /run by sb: metadata\.sb\.result has no passed outcome/, text(refused));
	await h.call({ action: "update", id: 1, metadata: result("passed", { head: r.start }) });
	const stale = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(stale.isError, true);
	assert.match(text(stale), new RegExp(`passed on ${r.start.slice(0, 12)}, not on the head ${head}`), text(stale));
	await h.call({ action: "update", id: 1, metadata: result("passed", { head }) });
	const done = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(done.isError, undefined, text(done));
	assert.match(text(done), new RegExp(`#1 completed on sb's passed outcome on ${head.slice(0, 12)}`));
});

test("a bound runner check keeps the void and merged-branch rules", async (t) => {
	const r = repo(t);
	const h = await launched(r);
	const work = r.commit("work");
	await h.call({ action: "update", id: 1, metadata: result("passed", { head: work }) });
	r.commit("more work");
	const moved = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(moved.isError, true, "the head moved past the passed commit and the branch is not merged");
	git(r.main, "merge", "-q", "--ff-only", "feat/x");
	const merged = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(merged.isError, undefined, text(merged));
	assert.match(text(merged), new RegExp(`#1 completed on sb's passed outcome on ${work.slice(0, 12)}`));

	const v = await launched(r, git(r.wt, "rev-parse", "HEAD"));
	r.commit("void work");
	const voided = await v.call({ action: "update", id: 1, status: "completed", metadata: result("void", { why: "superseded" }) });
	assert.equal(voided.isError, undefined, text(voided));
});

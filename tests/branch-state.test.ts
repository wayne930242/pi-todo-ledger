import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BRANCH_STATE_TTL_MS } from "../src/ledger/branch-state.ts";
import { load, snapshots, text, type Harness } from "./harness.ts";

// The binding record for cleanup (spec 2026-12-10-todo-anchor, sb section "Binding record for cleanup", Boss decision 5): a bound todo
// shows its branch's state on `list` and `get`, read lazily and cached, and sb's wrap asks for it with `todo:branches` to list the exact
// cleanup lines of merged branches (no force forms; unmerged ones are listed, never removed).

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
	}).trim();

function repo(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "ledger-branch-state-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const origin = join(dir, "origin.git");
	const main = join(dir, "main");
	const wt = join(dir, "wt");
	execFileSync("git", ["init", "-q", "--bare", origin]);
	execFileSync("git", ["init", "-q", "-b", "main", main]);
	git(main, "remote", "add", "origin", origin);
	writeFileSync(join(main, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
	git(main, "add", "package.json");
	git(main, "commit", "-q", "-m", "base");
	git(main, "push", "-q", "origin", "main");
	git(main, "worktree", "add", "-q", "-b", "feat/x", wt);
	return { dir, main, wt, common: join(main, ".git") };
}

type Branch = { session: string; id: number; uid?: string; ref: string; repo: string; worktree?: string; state?: string; head?: string | null; error?: string; cleanup: string[] };
async function branches(h: Harness, extra: Record<string, unknown> = {}) {
	const req: Record<string, unknown> = { v: 1, session: h.sessionId, ...extra };
	h.emit("todo:branches", req);
	assert.ok(req.out instanceof Promise, "the ledger fills out with a promise");
	return ((await req.out) as { branches: Branch[] }).branches;
}
const branchLine = async (h: Harness) => /^ {4}branch: .*$/m.exec(text(await h.call({ action: "list" })))?.[0].trim();

test("a bound todo shows its branch's state on list and get, cached; todo:branches gives sb's wrap the cleanup lines", async (t) => {
	const r = repo(t);
	const h = load({ cwd: r.main });
	await h.call({ action: "create", subject: "Port the parser", check: { verdicts: [{ kind: "review", text: "fresh reviewer" }] } });
	const item = snapshots(h.branch).at(-1)!.tasks[0].uid as string;
	await h.fire("tool_call", { toolName: "subagent", toolCallId: "launch", input: { item, cwd: r.wt } });
	await h.fire("tool_result", {
		toolName: "subagent", toolCallId: "launch", input: { item, cwd: r.wt },
		details: { id: "run-1", name: "worker", status: "started", item }, content: [{ type: "text", text: "started" }], isError: false,
	});
	git(r.wt, "commit", "-q", "--allow-empty", "-m", "work");
	const work = git(r.wt, "rev-parse", "HEAD");
	const bound = (snapshots(h.branch).at(-1)!.tasks[0].metadata as { boundBranch: { repo: string } }).boundBranch;
	assert.equal(await branchLine(h), `branch: feat/x unpushed @ ${work.slice(0, 7)}`);

	git(r.wt, "push", "-q", "-u", "origin", "feat/x");
	assert.equal(await branchLine(h), `branch: feat/x unpushed @ ${work.slice(0, 7)}`, "list reads the cached state, no git on every call");
	const pushed = await branches(h, { fresh: true });
	assert.equal(pushed.length, 1);
	assert.deepEqual(
		{ ...pushed[0], session: undefined },
		{ session: undefined, id: 1, uid: item, subject: "Port the parser", status: "pending", repo: bound.repo, ref: "feat/x", worktree: r.wt, base: "main", state: "pushed", head: work, cleanup: [] },
	);
	assert.equal(await branchLine(h), `branch: feat/x pushed @ ${work.slice(0, 7)}`, "a fresh read refreshes the cache");

	git(r.main, "merge", "-q", "--ff-only", "feat/x");
	const open = await branches(h, { fresh: true });
	assert.equal(open[0].state, "merged");
	assert.deepEqual(open[0].cleanup, [], "an open todo's worktree may still be in use: no cleanup line");
	await h.call({ action: "update", id: 1, verdict: { index: 0, who: "reviewer", result: "pass", head: work } });
	const done = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(done.isError, undefined, text(done));
	const [merged] = await branches(h, { fresh: true });
	const q = (s: string) => `'${s}'`;
	assert.deepEqual(merged.cleanup, [
		`git -C ${q(merged.repo)} worktree remove ${q(r.wt)}`,
		`git -C ${q(merged.repo)} branch -d ${q("feat/x")}`,
	]);
	assert.match(text(await h.call({ action: "get", id: 1 })), new RegExp(`^ {2}branch: feat/x merged into main @ ${work.slice(0, 7)}\\n {4}cleanup: git -C `, "m"));
	for (const line of merged.cleanup) execFileSync("sh", ["-c", line], { cwd: r.dir, stdio: "ignore" });
	assert.equal(existsSync(r.wt), false, "the lines run as written, without force");
	const [gone] = await branches(h, { fresh: true });
	assert.equal(gone.state, "deleted");
	assert.deepEqual(gone.cleanup, []);
});

for (const scenario of ["same-list path", "other-session path", "other-session branch", "worktree trailing slash", "repo symlink", "checkout switched", "checkout detached"] as const) {
	test(`get and session-filtered todo:branches suppress unsafe cleanup: ${scenario}`, async (t) => {
		const r = repo(t);
		const h = load({ cwd: r.main });
		const repoPath = scenario === "repo symlink" ? join(r.dir, "linked-repo") : r.common;
		if (scenario === "repo symlink") symlinkSync(r.common, repoPath, "dir");
		const binding = { repo: repoPath, ref: "feat/x", worktree: r.wt };
		const created = await h.call({ action: "create", subject: "Merged", metadata: { boundBranch: binding }, check: { verdicts: [{ kind: "review", text: "Reviewed" }] } });
		assert.equal(created.isError, undefined, text(created));
		const done = await h.call({ action: "update", id: 1, status: "completed", verdict: { index: 0, who: "reviewer", result: "pass", head: git(r.wt, "rev-parse", "HEAD") } });
		assert.equal(done.isError, undefined, text(done));
		assert.equal((await branches(h))[0].cleanup.length, 2);
		if (scenario === "checkout switched") git(r.wt, "switch", "-q", "-c", "feat/y");
		else if (scenario === "checkout detached") git(r.wt, "switch", "-q", "--detach");
		else {
			const owner = scenario === "same-list path" ? h : load({ cwd: r.main });
			const boundBranch = scenario === "other-session branch" || scenario === "repo symlink"
				? { repo: r.common, ref: binding.ref }
				: { ...binding, ref: "feat/y", worktree: scenario === "worktree trailing slash" ? `${r.wt}/` : r.wt };
			const open = await owner.call({ action: "create", subject: "Still working", metadata: { boundBranch } });
			assert.equal(open.isError, undefined, text(open));
		}
		const expected = scenario === "other-session branch" || scenario === "repo symlink" ? [] : [`git -C '${r.common}' branch -d 'feat/x'`];
		assert.deepEqual((await branches(h))[0].cleanup, expected);
		const got = text(await h.call({ action: "get", id: 1 }));
		assert.deepEqual([...got.matchAll(/^ {4}cleanup: (.+)$/gm)].map((m) => m[1]), expected);
	});
}

test("get reuses the worktree git read until the branch cache expires; fresh bypasses it", async (t) => {
	const r = repo(t);
	const h = load({ cwd: r.main });
	await h.call({ action: "create", subject: "Merged", metadata: { boundBranch: { repo: r.common, ref: "feat/x", worktree: r.wt } }, check: { verdicts: [{ kind: "review", text: "Reviewed" }] } });
	const done = await h.call({ action: "update", id: 1, status: "completed", verdict: { index: 0, who: "reviewer", result: "pass", head: git(r.wt, "rev-parse", "HEAD") } });
	assert.equal(done.isError, undefined, text(done));
	const trace = join(r.dir, "git-trace");
	const prev = process.env.GIT_TRACE2_EVENT;
	process.env.GIT_TRACE2_EVENT = trace;
	t.after(() => { if (prev === undefined) delete process.env.GIT_TRACE2_EVENT; else process.env.GIT_TRACE2_EVENT = prev; });
	const worktreeReads = () => readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((e) => e.event === "start" && e.argv.includes(r.wt)).length;
	const get = async () => assert.match(text(await h.call({ action: "get", id: 1 })), /cleanup: .*worktree remove/);
	await get();
	const first = worktreeReads();
	assert.ok(first > 0);
	await get();
	assert.equal(worktreeReads(), first, "no repeat git lookup in the worktree");
	await branches(h, { fresh: true });
	const fresh = worktreeReads();
	assert.ok(fresh > first, "fresh rereads the checkout");
	await get();
	assert.equal(worktreeReads(), fresh, "fresh refreshed the cache");
	const later = Date.now() + BRANCH_STATE_TTL_MS + 1;
	t.mock.method(Date, "now", () => later);
	await get();
	assert.ok(worktreeReads() > fresh, "TTL expiration rereads the checkout");
});

test("todo:branches: an unpushed branch is listed, never cleaned; another version is left unanswered", async (t) => {
	const r = repo(t);
	const h = load({ cwd: r.main });
	await h.call({ action: "create", subject: "Hand-bound", metadata: { boundBranch: { repo: r.common, ref: "feat/x", worktree: r.wt } } });
	await h.call({ action: "update", id: 1, status: "deleted" });
	await h.call({ action: "create", subject: "Still bound", metadata: { boundBranch: { repo: r.common, ref: "feat/x", worktree: r.wt } } });
	git(r.wt, "commit", "-q", "--allow-empty", "-m", "work");
	const list = await branches(h);
	assert.deepEqual(list.map((b) => [b.id, b.state, b.cleanup]), [[2, "unpushed", []]], "a deleted todo is left out");
	const req: Record<string, unknown> = { v: 2 };
	h.emit("todo:branches", req);
	assert.equal(req.out, undefined);
});

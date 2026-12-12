import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { contains, GitReadError } from "../src/ledger/git-branch.ts";
import { load, snapshots, text, type Harness } from "./harness.ts";

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
	}).trim();

/** A repository on `main` with a linked worktree on `feat/x` `commits` commits ahead (by default two: `older`, then `head`). */
function repo(t: TestContext, commits = 2) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "ledger-head-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const main = join(dir, "main");
	const wt = join(dir, "wt");
	execFileSync("git", ["init", "-q", "-b", "main", main]);
	git(main, "commit", "-q", "--allow-empty", "-m", "base");
	const base = git(main, "rev-parse", "HEAD");
	git(main, "worktree", "add", "-q", "-b", "feat/x", wt);
	const commit = (message: string) => {
		git(wt, "commit", "-q", "--allow-empty", "-m", message);
		return git(wt, "rev-parse", "HEAD");
	};
	const shas = Array.from({ length: commits }, (_, i) => commit(`work ${i}`));
	return { dir, main, wt, base, commit, older: shas.at(-2) ?? base, head: shas.at(-1) ?? base, gitDir: join(main, ".git") };
}

const last = (h: Harness) => snapshots(h.branch).at(-1)!.tasks[0];
const boundOf = (h: Harness) => (last(h).metadata as { boundBranch: Record<string, unknown> }).boundBranch;

/** Launch a child for `item` and return the text the ledger leaves on the launch's result ("" when it adds nothing). */
const launch = async (h: Harness, item: string, input: Record<string, unknown>) => {
	await h.fire("tool_call", { toolName: "subagent", toolCallId: "launch", input: { item, ...input } });
	const result = (await h.fire("tool_result", {
		toolName: "subagent", toolCallId: "launch", input: { item, ...input },
		details: { id: "run-1", name: "worker", status: "started", item }, content: [{ type: "text", text: "started" }], isError: false,
	})) as { content: Array<{ text?: string }> } | undefined;
	return result ? result.content.map((c) => c.text ?? "").join("\n") : "";
};

let bashCalls = 0;
/** Pi's bash tool running `npm test` in checkout `dir` from `h`'s session and finishing with exit 0: the ledger witnesses it on `dir`'s head. */
async function ran(h: Harness, dir: string) {
	const toolCallId = `bash-${++bashCalls}`;
	const input = { command: `cd ${dir} && npm test` };
	await h.fire("tool_call", { toolName: "bash", toolCallId, input });
	await h.fire("tool_result", {
		toolName: "bash", toolCallId, input, content: [{ type: "text", text: "ok" }],
		structuredContent: { output: "ok", truncated: false, exit_code: 0, wall_time_seconds: 0.1 }, isError: false,
	});
}

/** A todo created in the main checkout and launched into the worktree, which binds it. */
async function launched(r0: ReturnType<typeof repo>) {
	const h = load({ cwd: r0.main });
	await h.call({ action: "create", subject: "Port the parser", anchor: "`npm test`" });
	await launch(h, last(h).uid as string, { cwd: r0.wt });
	return h;
}


/** One in-progress todo bound to `feat/x` of the repository at `repoPath`. */
async function bound(repoPath: string, extra: Record<string, unknown> = {}) {
	const h = load();
	await h.call({ action: "create", subject: "Port the parser", anchor: "`npm test`" });
	const r = await h.call({ action: "update", id: 1, status: "in_progress", metadata: { boundBranch: { repo: repoPath, ref: "feat/x", ...extra } } });
	assert.equal(r.isError, undefined, text(r));
	return h;
}

test("a bound todo with no evidence is refused, and stays open", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	const r = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(r.isError, true);
	const message = text(r);
	assert.match(message, /#1/);
	assert.match(message, /feat\/x/);
	assert.ok(message.includes(r0.head), message);
	assert.match(message, /no passing evidence/i);
	assert.equal(last(h).status, "in_progress");
});

test("a bound review can close as void without a witnessed pass", async (t) => {
	const h = await bound(repo(t).wt);
	const sb = { result: { outcome: "void", why: "superseded" } };
	const r = await h.call({ action: "update", id: 1, status: "completed", metadata: { sb } });
	assert.equal(r.isError, undefined, text(r));
	assert.doesNotMatch(text(r), /runs this session witnessed/);
	assert.equal(last(h).status, "completed");
	assert.deepEqual((last(h).metadata as Record<string, unknown>).sb, sb);
	assert.equal(last(h).evidence, undefined);
});

test("void is not a pass even when this session witnessed the anchor", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.gitDir);
	await ran(h, r0.wt);
	const metadata = { void: { why: "Review found a blocker" } };
	const close = { action: "update", id: 1, status: "completed", metadata };
	const pass = await h.call({ ...close, evidence: [{ command: "npm test", result: "pass" }] });
	assert.equal(pass.isError, true, "a void update cannot append a pass");
	assert.equal(last(h).status, "in_progress");
	const done = await h.call({ ...close, evidence: [{ command: "review", result: "fail" }] });
	assert.equal(done.isError, undefined, text(done));
	assert.doesNotMatch(text(done), /runs this session witnessed/);
	const list = await h.call({ action: "list", status: "completed" });
	assert.match(text(list), /\[completed\] #1/);
	const task = last(h) as { metadata: typeof metadata; evidence: Array<{ result: string }> };
	assert.deepEqual(task.metadata.void, metadata.void);
	assert.deepEqual(task.evidence.map(e => e.result), ["fail"]);
	const erase = await h.call({ action: "update", id: 1, metadata: { void: null } });
	assert.equal(erase.isError, true, "a completed void must not become an unverified success");
});

test("only an explicit void completion waives the evidence check", async (t) => {
	const h = await bound(repo(t).wt);
	const sb = { result: { outcome: "void" } };
	await h.call({ action: "update", id: 1, metadata: { sb } });
	for (const metadata of [undefined, { sb: { result: { outcome: "pass" } } }]) {
		const r = await h.call({ action: "update", id: 1, status: "completed", metadata });
		assert.equal(r.isError, true, text(r));
		assert.equal(last(h).status, "in_progress");
	}
	const done = await h.call({ action: "update", id: 1, status: "completed", metadata: { void: { why: "Superseded" } } });
	assert.equal(done.isError, undefined, text(done));
});

test("a void marker beside another sb outcome is refused", async (t) => {
	const h = await bound(repo(t).wt);
	const r = await h.call({ action: "update", id: 1, status: "completed", metadata: { void: { why: "Superseded" }, sb: { result: { outcome: "passed" } } } });
	assert.equal(r.isError, true, text(r));
	assert.match(text(r), /void/);
	assert.equal(last(h).status, "in_progress");
});

test("metadata.void requires a short nonblank reason in its own namespace", async () => {
	const h = load();
	h.emit("todo:namespace", { v: 1, ns: "void", validate: () => undefined });
	await h.call({ action: "create", subject: "Review" });
	for (const value of [true, {}, { why: 7 }, { why: "  " }, { why: "x".repeat(161) }]) {
		const r = await h.call({ action: "update", id: 1, status: "completed", metadata: { void: value } });
		assert.equal(r.isError, true, JSON.stringify(value));
		assert.match(text(r), /metadata\.void refused/);
	}
});

test("evidence on an older commit is refused, naming the head and the commits seen", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	const r = await h.call({ action: "update", id: 1, status: "completed", evidence: [{ command: "npm test", sha: r0.older, result: "pass" }] });
	assert.equal(r.isError, true);
	const message = text(r);
	assert.ok(message.includes(r0.head), message);
	assert.ok(message.includes(r0.older.slice(0, 12)), message);
	assert.match(message, /run the anchor/i);
	assert.equal(last(h).status, "in_progress");
	assert.equal(last(h).evidence, undefined, "a refused call records nothing");
});

test("failing evidence on the head is refused", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	const r = await h.call({ action: "update", id: 1, status: "completed", evidence: [{ command: "npm test", sha: r0.head, result: "fail" }] });
	assert.equal(r.isError, true, text(r));
});

test("passing evidence on the head completes, in the same call or an earlier one, by full or short sha", async (t) => {
	const r0 = repo(t);
	const same = await bound(r0.wt);
	await ran(same, r0.wt);
	const r = await same.call({ action: "update", id: 1, status: "completed", evidence: [{ command: "npm test", sha: r0.head, result: "pass" }] });
	assert.equal(r.isError, undefined, text(r));
	assert.equal(last(same).status, "completed");

	const earlier = await bound(r0.gitDir);
	await ran(earlier, r0.wt);
	await earlier.call({ action: "update", id: 1, evidence: [{ command: "npm test", sha: r0.head.slice(0, 7).toUpperCase(), result: "pass" }] });
	const done = await earlier.call({ action: "update", id: 1, status: "completed" });
	assert.equal(done.isError, undefined, text(done));
});

test("a sha prefix shorter than seven characters does not count", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	const r = await h.call({ action: "update", id: 1, status: "completed", evidence: [{ command: "npm test", sha: r0.head.slice(0, 6), result: "pass" }] });
	assert.equal(r.isError, true, text(r));
});

test("a todo bound to no branch completes as before", async () => {
	const h = load();
	await h.call({ action: "create", subject: "Plain" });
	const r = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(r.isError, undefined, text(r));
	assert.equal(last(h).status, "completed");
});

test("an unreadable repository refuses with its reason", async (t) => {
	const r0 = repo(t);
	const h = await bound(join(r0.dir, "gone"));
	const r = await h.call({ action: "update", id: 1, status: "completed", evidence: [{ command: "npm test", sha: r0.head, result: "pass" }] });
	assert.equal(r.isError, true);
	assert.match(text(r), /cannot be read/);
	assert.ok(text(r).includes(join(r0.dir, "gone")), text(r));
});

test("a missing branch refuses with its reason when no tested commit is in the base", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.main, { base: "main" });
	git(r0.main, "worktree", "remove", "--force", r0.wt);
	git(r0.main, "branch", "-D", "feat/x");
	const r = await h.call({ action: "update", id: 1, status: "completed", evidence: [{ command: "npm test", sha: r0.head, result: "pass" }] });
	assert.equal(r.isError, true);
	assert.match(text(r), /no longer exists/);
	assert.match(text(r), /main/);
});

test("a hand-made binding has no merged exemption: a merged head still needs its evidence", async (t) => {
	const r0 = repo(t);
	git(r0.main, "merge", "-q", "--ff-only", "feat/x");
	const h = await bound(r0.wt);
	const none = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(none.isError, true, text(none));
	await ran(h, r0.wt);
	const ok = await h.call({ action: "update", id: 1, status: "completed", evidence: [{ command: "npm test", sha: r0.head, result: "pass" }] });
	assert.equal(ok.isError, undefined, text(ok));
});

test("a launch records the head it started on; a branch with no commits since needs evidence even though the base holds it", async (t) => {
	const r0 = repo(t, 0);
	const h = await launched(r0);
	assert.equal(boundOf(h).start, r0.base);
	const r = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(r.isError, true, text(r));
	assert.ok(text(r).includes(r0.base), text(r));
});

test("a launched branch whose head the base holds still needs passing evidence on a commit of its own work there", async (t) => {
	const r0 = repo(t, 0);
	const h = await launched(r0);
	const work = r0.commit("work");
	await ran(h, r0.wt);
	git(r0.main, "merge", "-q", "--ff-only", "feat/x");
	git(r0.main, "commit", "-q", "--allow-empty", "-m", "later work on main");
	git(r0.wt, "merge", "-q", "--ff-only", "main");
	const none = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(none.isError, true, "the head no longer has a witness; the merge exemption still needs an evidence pointer to the older tested commit");
	const ok = await h.call({ action: "update", id: 1, status: "completed", evidence: [{ command: "npm test", sha: work, result: "pass" }] });
	assert.equal(ok.isError, undefined, text(ok));
});

test("a branch with no commits of its own, fast-forwarded to a newer base, does not complete on base evidence (repro G)", async (t) => {
	const r0 = repo(t, 0);
	const h = await launched(r0);
	git(r0.main, "commit", "-q", "--allow-empty", "-m", "someone else's work");
	git(r0.wt, "merge", "-q", "--ff-only", "main");
	const none = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(none.isError, true, text(none));
	const forkPoint = await h.call({ action: "update", id: 1, status: "completed", evidence: [{ command: "npm test", sha: r0.base, result: "pass" }] });
	assert.equal(forkPoint.isError, true, text(forkPoint));
});

test("a launched branch deleted after its merge completes when a tested commit of its own work is in the base", async (t) => {
	const r0 = repo(t, 0);
	const h = await launched(r0);
	const older = r0.commit("older");
	await ran(h, r0.wt);
	r0.commit("head");
	git(r0.main, "merge", "-q", "--ff-only", "feat/x");
	git(r0.main, "worktree", "remove", "--force", r0.wt);
	git(r0.main, "branch", "-d", "feat/x");
	const none = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(none.isError, true, "a deleted branch with no tested commit cannot show it merged");
	const unknown = "0123456789abcdef0123456789abcdef01234567";
	const ok = await h.call({ action: "update", id: 1, status: "completed", evidence: [{ command: "npm test", sha: unknown, result: "pass" }, { command: "npm test", sha: older, result: "pass" }] });
	assert.equal(ok.isError, undefined, `a tested sha the repository does not have is skipped: ${text(ok)}`);
});

for (const scenario of ["pinned", "configured later", "wrong target", "missing target", "unconfigured"] as const) {
	test(`integration base: deleted branch, ${scenario}`, async (t) => {
		const r0 = repo(t, 0);
		const configure = (name: string) => git(r0.main, "config", "--local", "pi-todo-ledger.base", name);
		if (scenario !== "unconfigured" && scenario !== "configured later") configure("develop");
		const h = await launched(r0);
		const work = r0.commit("tested work");
		await ran(h, r0.wt);
		if (scenario === "pinned") configure("release"); // The recorded base wins.
		if (scenario === "configured later") configure("develop"); // A binding with no base reads the setting.
		git(r0.main, "switch", "-q", "-c", "develop");
		git(r0.main, "merge", "-q", "--ff-only", "feat/x");
		// Local develop contains the work in every case; only the last fetched remote ref counts.
		if (scenario !== "missing target") git(r0.main, "update-ref", "refs/remotes/origin/develop", scenario === "wrong target" ? r0.base : work);
		if (scenario === "wrong target" || scenario === "missing target") git(r0.main, "branch", "-f", "main", work);
		git(r0.main, "worktree", "remove", r0.wt);
		git(r0.main, "branch", "-d", "feat/x");
		const result = await h.call({ action: "update", id: 1, status: "completed", evidence: [{ command: "npm test", sha: work, result: "pass" }] });
		if (scenario === "pinned" || scenario === "configured later") {
			assert.equal(result.isError, undefined, text(result));
			assert.equal(last(h).status, "completed");
			assert.equal(boundOf(h).base, scenario === "pinned" ? "refs/remotes/origin/develop" : undefined);
		} else {
			assert.equal(result.isError, true, text(result));
			assert.match(text(result), scenario === "unconfigured" ? /own work in main/ : /origin\/develop/);
			assert.notEqual(last(h).status, "completed");
		}
	});
}

test("a deleted branch does not count a tested commit from before its start, nor any for a hand-made binding (repro D)", async (t) => {
	const r0 = repo(t, 0);
	const h = await launched(r0);
	await h.call({ action: "update", id: 1, status: "in_progress", evidence: [{ command: "npm test", sha: r0.base, result: "pass" }] });
	r0.commit("unverified work");
	git(r0.main, "worktree", "remove", "--force", r0.wt);
	git(r0.main, "branch", "-D", "feat/x");
	const r = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(r.isError, true, text(r));

	const r1 = repo(t, 0);
	const hand = await bound(r1.gitDir);
	const tested = r1.commit("tested");
	git(r1.main, "merge", "-q", "--ff-only", "feat/x");
	git(r1.main, "worktree", "remove", "--force", r1.wt);
	git(r1.main, "branch", "-d", "feat/x");
	const handResult = await hand.call({ action: "update", id: 1, status: "completed", evidence: [{ command: "npm test", sha: tested, result: "pass" }] });
	assert.equal(handResult.isError, true, "a hand-made binding has no start to tell the branch's own work from the base's");
});

/** Run `body` with a `git` on PATH that kills itself when its arguments contain `match`, as a hung git killed by its timeout would end. */
async function withDyingGit<T>(dir: string, match: string, body: () => Promise<T>): Promise<T> {
	const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	const bin = join(dir, "dying-bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *'${match}'*) kill -9 $$;; esac\nexec '${real}' "$@"\n`);
	chmodSync(join(bin, "git"), 0o755);
	const path = process.env.PATH;
	process.env.PATH = `${bin}:${path}`;
	try {
		return await body();
	} finally {
		process.env.PATH = path;
	}
}

test("a git read that dies is refused as unreadable, not taken for a deleted branch (repro F)", async (t) => {
	const r0 = repo(t, 0);
	const h = await launched(r0);
	await h.call({ action: "update", id: 1, status: "in_progress", evidence: [{ command: "npm test", sha: r0.base, result: "pass" }] });
	r0.commit("unverified work");
	const r = await withDyingGit(r0.dir, "refs/heads/feat/x^{commit}", () => h.call({ action: "update", id: 1, status: "completed" }));
	assert.equal(r.isError, true, text(r));
	assert.match(text(r), /could not read/);
	assert.doesNotMatch(text(r), /no longer exists/);
	assert.equal(last(h).status, "in_progress");
});

test("a launch whose branch read dies still binds the owner and warns that the todo is not bound to the branch", async (t) => {
	const r0 = repo(t);
	const h = load({ cwd: r0.main });
	await h.call({ action: "create", subject: "Port", anchor: "`npm test`" });
	const item = last(h).uid as string;
	await h.fire("tool_call", { toolName: "subagent", toolCallId: "launch", input: { item, cwd: r0.wt } });
	const result = (await withDyingGit(r0.dir, "symbolic-ref", () => h.fire("tool_result", {
		toolName: "subagent", toolCallId: "launch", input: { item, cwd: r0.wt },
		details: { id: "run-1", name: "worker", status: "started", item }, content: [{ type: "text", text: "started" }], isError: false,
	}))) as { content: Array<{ text?: string }> } | undefined;
	assert.equal(last(h).owner, "worker");
	assert.equal((last(h).metadata as Record<string, unknown>).boundBranch, undefined);
	assert.match(result?.content.map((c) => c.text ?? "").join("\n") ?? "", /could not read/);
});

test("a squash-merged, deleted branch is refused with the command that restores it at its last head (repro E)", async (t) => {
	const r0 = repo(t, 0);
	const h = await launched(r0);
	const older = r0.commit("older");
	await ran(h, r0.wt);
	const head = r0.commit("head");
	await ran(h, r0.wt);
	await h.call({ action: "update", id: 1, evidence: [{ command: "npm test", sha: older, result: "pass" }, { command: "npm test", sha: head, result: "pass" }] });
	git(r0.main, "merge", "-q", "--squash", "feat/x");
	git(r0.main, "commit", "-q", "--allow-empty", "-m", "squash");
	git(r0.main, "worktree", "remove", "--force", r0.wt);
	git(r0.main, "branch", "-D", "feat/x");
	const r = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(r.isError, true, text(r));
	const restore = `git -C '${r0.gitDir}' branch feat/x <last head>`;
	assert.ok(text(r).includes(restore), text(r));
	assert.match(text(r), /at its last head \(the merged commit\)/);
	assert.ok(text(r).includes(`if it is not ${head}`), text(r));
	git(r0.main, "branch", "feat/x", head);
	const done = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(done.isError, undefined, text(done));
});

test("an open todo keeps its binding: no unbinding, no change of ref, base or start by hand; deleting stays allowed", async (t) => {
	const r0 = repo(t);
	const h = await launched(r0);
	const b = boundOf(h);
	const changes: Array<[string, unknown]> = [
		["unbind", null],
		["base onto the branch itself (repro B)", { ...b, base: "feat/x" }],
		["another base", { ...b, base: "main" }],
		["ref (repro C)", { ...b, ref: "main" }],
		["start", { ...b, start: r0.base }],
		["start dropped", { repo: b.repo, ref: b.ref, worktree: b.worktree }],
	];
	for (const [what, value] of changes) {
		const r = await h.call({ action: "update", id: 1, status: "completed", metadata: { boundBranch: value } });
		assert.equal(r.isError, true, what);
		assert.match(text(r), /binding|boundBranch/, what);
		assert.doesNotMatch(text(r), /rebind/, what);
	}
	const moved = await h.call({ action: "update", id: 1, metadata: { boundBranch: { ...b, worktree: join(r0.dir, "elsewhere") } } });
	assert.equal(moved.isError, undefined, text(moved));
	const del = await h.call({ action: "delete", id: 1 });
	assert.equal(del.isError, undefined, text(del));
	const cancel = await bound(r0.wt);
	const tomb = await cancel.call({ action: "update", id: 1, status: "deleted" });
	assert.equal(tomb.isError, undefined, text(tomb));
});

test("an open todo may point its binding at another clone only when its repository cannot be read", async (t) => {
	const r0 = repo(t);
	const h = await launched(r0);
	await ran(h, r0.wt);
	const clone = join(r0.dir, "clone");
	execFileSync("git", ["clone", "-q", r0.main, clone]);
	git(clone, "branch", "feat/x", "origin/feat/x");
	const early = await h.call({ action: "update", id: 1, metadata: { boundBranch: { ...boundOf(h), repo: clone } } });
	assert.equal(early.isError, true, "the bound repository still reads");
	assert.match(text(early), /repo/);
	renameSync(r0.main, join(r0.dir, "main-moved"));
	const moved = await h.call({ action: "update", id: 1, metadata: { boundBranch: { ...boundOf(h), repo: clone } } });
	assert.equal(moved.isError, undefined, text(moved));
	const both = await h.call({ action: "update", id: 1, metadata: { boundBranch: { ...boundOf(h), repo: r0.dir, ref: "main" } } });
	assert.equal(both.isError, true, "the ref still cannot change");
	const done = await h.call({ action: "update", id: 1, status: "completed", evidence: [{ command: "npm test", sha: r0.head, result: "pass" }] });
	assert.equal(done.isError, undefined, text(done));
});

test("a stale clone cannot take a binding whose repository still reads (repro I)", async (t) => {
	const r0 = repo(t, 0);
	const clone = join(r0.dir, "clone");
	execFileSync("git", ["clone", "-q", r0.main, clone]);
	git(r0.main, "commit", "-q", "--allow-empty", "-m", "main moves");
	const wt2 = join(r0.dir, "wt2");
	git(r0.main, "worktree", "add", "-q", "-b", "feat/y", wt2);
	const h = load({ cwd: r0.main });
	await h.call({ action: "create", subject: "Port", anchor: "`npm test`" });
	await launch(h, last(h).uid as string, { cwd: wt2 });
	git(wt2, "commit", "-q", "--allow-empty", "-m", "unverified");
	await h.call({ action: "update", id: 1, evidence: [{ command: "npm test", sha: r0.base, result: "pass" }] });
	const r = await h.call({ action: "update", id: 1, status: "completed", metadata: { boundBranch: { ...boundOf(h), repo: clone } } });
	assert.equal(r.isError, true, text(r));
});

test("an exemption needs the start in the repository, and an ancestor of the tested commit", async (t) => {
	const r0 = repo(t, 0);
	const clone = join(r0.dir, "clone");
	execFileSync("git", ["clone", "-q", r0.main, clone]);
	git(r0.main, "commit", "-q", "--allow-empty", "-m", "main moves");
	const wt2 = join(r0.dir, "wt2");
	git(r0.main, "worktree", "add", "-q", "-b", "feat/y", wt2);
	const h = load({ cwd: r0.main });
	await h.call({ action: "create", subject: "Port", anchor: "`npm test`" });
	await launch(h, last(h).uid as string, { cwd: wt2 });
	// The clone has work of its own on main, which knows nothing of the launch's start.
	git(clone, "commit", "-q", "--allow-empty", "-m", "unrelated");
	const unrelated = git(clone, "rev-parse", "HEAD");
	renameSync(r0.main, join(r0.dir, "main-moved"));
	const moved = await h.call({ action: "update", id: 1, metadata: { boundBranch: { ...boundOf(h), repo: clone } } });
	assert.equal(moved.isError, undefined, text(moved));
	const r = await h.call({ action: "update", id: 1, status: "completed", evidence: [{ command: "npm test", sha: unrelated, result: "pass" }] });
	assert.equal(r.isError, true, text(r));
	assert.match(text(r), /start/);
});

test("a commit git does not know is a read error, never 'not an ancestor'", async (t) => {
	const r0 = repo(t);
	await assert.rejects(contains(r0.main, "0123456789abcdef0123456789abcdef01234567", r0.head), GitReadError);
	assert.equal(await contains(r0.main, r0.head, r0.base), false);
	assert.equal(await contains(r0.main, r0.base, r0.head), true);
});

test("a start is recorded by a launch only, never set by hand", async (t) => {
	const r0 = repo(t);
	const h = load();
	const created = await h.call({ action: "create", subject: "Port", metadata: { boundBranch: { repo: r0.wt, ref: "feat/x", start: r0.older } } });
	assert.equal(created.isError, true, text(created));
	assert.match(text(created), /start/);
	await h.call({ action: "create", subject: "Port", anchor: "`npm test`" });
	const added = await h.call({ action: "update", id: 1, metadata: { boundBranch: { repo: r0.wt, ref: "feat/x", start: r0.older } } });
	assert.equal(added.isError, true, text(added));
});

test("a base naming the branch itself, or its remote-tracking ref, is refused", async (t) => {
	const r0 = repo(t);
	for (const base of ["feat/x", "refs/heads/feat/x", "refs/remotes/origin/feat/x", "remotes/origin/feat/x"]) {
		const h = load();
		await h.call({ action: "create", subject: "Port", anchor: "`npm test`" });
		const r = await h.call({ action: "update", id: 1, metadata: { boundBranch: { repo: r0.wt, ref: "feat/x", base } } });
		assert.equal(r.isError, true, base);
	}
	git(r0.main, "update-ref", "refs/remotes/origin/feat/x", r0.head);
	const h = await bound(r0.wt, { base: "origin/feat/x" });
	const r = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(r.isError, true);
	assert.match(text(r), /base origin\/feat\/x is the branch itself/);
});

test("a launch onto another branch reads a hand-made base naming the branch itself as before, with no read error (RV-F001)", async (t) => {
	const r0 = repo(t, 1);
	git(r0.main, "update-ref", "refs/remotes/origin/feat/x", r0.head);
	const h = await bound(r0.wt, { base: "origin/feat/x" });
	const review = join(r0.dir, "review");
	git(r0.main, "worktree", "add", "-q", "-b", "review/x", review, r0.head);
	const said = await launch(h, last(h).uid as string, { cwd: review });
	assert.doesNotMatch(said, /is the branch itself/, "the rebind check keeps its old reading");
	assert.doesNotMatch(said, /keeps its binding$/m);
});

test("a later launch keeps an open branch's binding, and the launch result names the branch kept (repro H)", async (t) => {
	const r0 = repo(t, 0);
	const h = await launched(r0);
	const h1 = r0.commit("H1");
	await h.call({ action: "update", id: 1, evidence: [{ command: "npm test", sha: h1, result: "pass" }] });
	const same = await launch(h, last(h).uid as string, { cwd: r0.wt });
	assert.equal(boundOf(h).start, r0.base, "the same branch keeps its start");
	assert.doesNotMatch(same, /stays bound/);
	const review = join(r0.dir, "review");
	git(r0.main, "worktree", "add", "-q", "-b", "review/x", review, h1);
	const warned = await launch(h, last(h).uid as string, { cwd: review });
	assert.equal(boundOf(h).ref, "feat/x");
	assert.equal(boundOf(h).start, r0.base);
	assert.match(warned, /stays bound to branch feat\/x/);
	assert.equal(last(h).owner, "worker", "the owner binding still happens");
	r0.commit("H2 unverified fix");
	const r = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(r.isError, true, text(r));
});

test("a later launch rebinds a todo whose branch was deleted, with a new start", async (t) => {
	const r0 = repo(t, 0);
	const h = await launched(r0);
	git(r0.main, "worktree", "remove", "--force", r0.wt);
	git(r0.main, "branch", "-D", "feat/x");
	git(r0.main, "commit", "-q", "--allow-empty", "-m", "main moves");
	const next = join(r0.dir, "next");
	git(r0.main, "worktree", "add", "-q", "-b", "feat/y", next);
	await launch(h, last(h).uid as string, { cwd: next });
	assert.deepEqual(boundOf(h), { repo: r0.gitDir, ref: "feat/y", worktree: next, start: git(next, "rev-parse", "HEAD") });
});

test("a later launch rebinds a todo whose branch merged with a tested commit of its own work", async (t) => {
	const r0 = repo(t, 0);
	const h = await launched(r0);
	const work = r0.commit("work");
	await h.call({ action: "update", id: 1, evidence: [{ command: "npm test", sha: work, result: "pass" }] });
	git(r0.main, "merge", "-q", "--ff-only", "feat/x");
	const next = join(r0.dir, "next");
	git(r0.main, "worktree", "add", "-q", "-b", "feat/y", next);
	const kept = await launch(h, last(h).uid as string, { cwd: next });
	assert.equal(boundOf(h).ref, "feat/x", "hand-written evidence the session never ran does not show the work tested");
	assert.match(kept, /stays bound to branch feat\/x/);
	assert.match(kept, /witnessed in this session/, "the notice says the tested commit must be witnessed by the launching session");
	await ran(h, r0.wt);
	await launch(h, last(h).uid as string, { cwd: next });
	assert.equal(boundOf(h).ref, "feat/y");
	assert.equal(boundOf(h).start, work);
});

test("integration base: a later launch rechecks a base-less binding before replacing it", async (t) => {
	const r0 = repo(t, 0);
	const h = await launched(r0);
	git(r0.main, "config", "--local", "pi-todo-ledger.base", "develop");
	const work = r0.commit("work");
	await ran(h, r0.wt);
	await h.call({ action: "update", id: 1, evidence: [{ command: "npm test", sha: work, result: "pass" }] });
	const next = join(r0.dir, "next");
	git(r0.main, "worktree", "add", "-q", "-b", "feat/y", next);
	const ontoNext = () => launch(h, last(h).uid as string, { cwd: next });
	assert.match(await ontoNext(), /stays bound.*origin\/develop/);
	git(r0.main, "update-ref", "refs/remotes/origin/develop", work);
	await ontoNext();
	assert.equal(boundOf(h).ref, "feat/y");
	assert.equal(boundOf(h).base, "refs/remotes/origin/develop");
});

test("metadata.boundBranch must name a repository and a branch", async () => {
	const h = load();
	await h.call({ action: "create", subject: "Shape" });
	for (const value of ["feat/x", { ref: "feat/x" }, { repo: "relative/path", ref: "feat/x" }, { repo: "/r", ref: "" }, { repo: "/r", ref: "x", extra: 1 }]) {
		const r = await h.call({ action: "update", id: 1, metadata: { boundBranch: value } });
		assert.equal(r.isError, true, JSON.stringify(value));
		assert.match(text(r), /metadata\.boundBranch refused #1/);
	}
});

test("a launch into a linked worktree binds the todo to that worktree's branch", async (t) => {
	const r0 = repo(t);
	const h = load({ cwd: r0.main });
	await h.call({ action: "create", subject: "Port", anchor: "`npm test`" });
	await launch(h, last(h).uid as string, { cwd: r0.wt });
	assert.deepEqual(boundOf(h), { repo: r0.gitDir, ref: "feat/x", worktree: r0.wt, start: r0.head });
	const r = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(r.isError, true, "the launch binding is enforced");
});

test("a launch without a cwd, into the parent's own checkout, or into a main checkout binds no branch", async (t) => {
	const r0 = repo(t);
	for (const [cwd, input] of [[r0.main, {}], [r0.wt, { cwd: r0.wt }], [r0.wt, { cwd: r0.main }]] as const) {
		const h = load({ cwd });
		await h.call({ action: "create", subject: "Scout" });
		await launch(h, last(h).uid as string, input);
		assert.equal(last(h).owner, "worker", "the owner binding still happens");
		assert.equal((last(h).metadata as Record<string, unknown>).boundBranch, undefined, JSON.stringify(input));
	}
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { load, snapshots, text, type Harness } from "./harness.ts";

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
	}).trim();

/** A repository on `main` (with a package.json declaring `test` and `check`) and a linked worktree on `feat/x` one commit ahead. */
function repo(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "ledger-check-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const main = join(dir, "main");
	const wt = join(dir, "wt");
	execFileSync("git", ["init", "-q", "-b", "main", main]);
	writeFileSync(join(main, "package.json"), JSON.stringify({ scripts: { test: "node --test", check: "tsc" } }));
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

const last = (h: Harness) => snapshots(h.branch).at(-1)!.tasks.at(-1) as Record<string, unknown>;
const fails = (h: Harness) => h.branch.filter((e) => (e as { customType?: string }).customType === "todo/witness-fail");

let calls = 0;
/** Launch a child on the newest todo into `dir`, which binds the todo to the branch checked out there, starting at its head. */
async function launchInto(h: Harness, dir: string) {
	const item = last(h).uid as string;
	const call = { toolName: "subagent", toolCallId: `launch-${++calls}`, input: { item, cwd: dir } };
	await h.fire("tool_call", call);
	await h.fire("tool_result", { ...call, details: { id: `run-${calls}`, name: "worker", status: "started", item }, content: [{ type: "text", text: "started" }], isError: false });
	return (last(h).metadata as { boundBranch: { repo: string; ref: string; start: string } }).boundBranch;
}

/** Create a todo in the main checkout with `fields` and launch a child for it into the worktree, which binds it with a start. */
async function launched(r: ReturnType<typeof repo>, fields: Record<string, unknown>) {
	const h = load({ cwd: r.main });
	await h.call({ action: "create", subject: "Port the parser", ...fields });
	assert.equal((await launchInto(h, r.wt)).start, r.start);
	return h;
}

/** Pi's bash tool running `command` and ending with `exit`. */
async function bash(h: Harness, command: string, exit = 0) {
	const toolCallId = `bash-${++calls}`;
	await h.fire("tool_call", { toolName: "bash", toolCallId, input: { command } });
	const result = (await h.fire("tool_result", {
		toolName: "bash", toolCallId, input: { command },
		content: [{ type: "text", text: exit ? `Command exited with code ${exit}` : "ok" }],
		structuredContent: { output: "", truncated: false, exit_code: exit, wall_time_seconds: 0.1 }, isError: exit !== 0,
	})) as { content: Array<{ text?: string }> } | undefined;
	return result ? result.content.map((c) => c.text ?? "").join("\n") : "";
}

const complete = (h: Harness, extra: Record<string, unknown> = {}) => h.call({ action: "update", id: 1, status: "completed", ...extra });

test("a bound todo without a check completes while its branch has no commits since its start, and not after", async (t) => {
	const r = repo(t);
	const h = await launched(r, {});
	const done = await complete(h);
	assert.equal(done.isError, undefined, text(done));
	assert.match(text(done), /completed without a check: branch feat\/x has no commits since its start/);
	const h2 = await launched(r, {});
	r.commit("work");
	const refused = await complete(h2);
	assert.equal(refused.isError, true);
	assert.match(text(refused), /has no check, and its bound branch feat\/x .* gained commits since its start .*Set a check/);
});

test("a verdict-only bound check completes once its verdicts are recorded as passing, with no run", async (t) => {
	const r = repo(t);
	const h = await launched(r, { check: { verdicts: [{ kind: "review", text: "reader test" }] } });
	const head = r.commit("draft");
	const early = await complete(h);
	assert.equal(early.isError, true);
	assert.match(text(early), /verdicts review \(reader test\) are not recorded as passing\. Record each with update \(verdict:/);
	const headless = await h.call({ action: "update", id: 1, verdict: { index: 0, who: "reader", result: "pass" } });
	assert.match(text(headless), /^Error: #1 is bound to a branch: verdict\.head must name the commit/);
	const bad = await h.call({ action: "update", id: 1, verdict: { index: 3, who: "reader", result: "pass", head } });
	assert.match(text(bad), /^Error: #1: verdict\.index 3 names no verdict of its check \(verdicts: 0 review\)/);
	const failed = await h.call({ action: "update", id: 1, verdict: { index: 0, who: "reader", result: "fail", head } });
	assert.match(text(failed), /0 review \(reader test\): fail by reader @ [0-9a-f]{7}/, "recording shows the block");
	assert.equal((await complete(h)).isError, true, "a failing verdict does not complete");
	const done = await complete(h, { verdict: { index: 0, who: "reader", result: "pass", head } });
	assert.equal(done.isError, undefined, text(done));
	assert.match(text(done), /completed on recorded verdicts: review \(reader test\) by reader @ /);
	const recorded = (last(h).check as { recorded: Array<Record<string, unknown>> }).recorded;
	assert.deepEqual(recorded.map((x) => [x.who, x.result, x.head]), [["reader", "fail", head], ["reader", "pass", head]]);
});

test("green on the head completes a check only with its verdicts recorded", async (t) => {
	const r = repo(t);
	const h = await launched(r, { check: { commands: ["npm test"], verdicts: [{ kind: "review", text: "fresh reviewer, P0/P1 = 0" }] } });
	const head = r.commit("work");
	await bash(h, `cd ${r.wt} && npm test`);
	const refused = await complete(h);
	assert.equal(refused.isError, true);
	assert.match(text(refused), new RegExp(`whose head ${head} was witnessed green, but its verdicts review \\(fresh reviewer, P0/P1 = 0\\) are not recorded as passing`));
	await h.call({ action: "update", id: 1, verdict: { index: 0, who: "reviewer", result: "pass", head } });
	assert.match(text(await h.call({ action: "get", id: 1 })), new RegExp(`^Check #1 \\(shown, bound to feat/x @ ${head.slice(0, 7)}\\)$`, "m"));
	const done = await complete(h);
	assert.equal(done.isError, undefined, text(done));
});

test("a new command needs a witnessed failing run on a commit of the branch's own work before its green counts", async (t) => {
	const r = repo(t);
	const h = await launched(r, { check: { commands: ["npm test", "npm run check"], new: [0] } });
	const phase = async () => /^Check #1 \((\w+)/m.exec(text(await h.call({ action: "get", id: 1 })))?.[1];
	assert.equal(await phase(), "locked");
	await bash(h, `cd ${r.wt} && npm test`, 1);
	assert.equal(fails(h).length, 1, "a failing run on the start is recorded");
	const red = r.commit("red test");
	await bash(h, `cd ${r.wt} && npm run check`, 1);
	await bash(h, `cd ${r.wt} && npm test && npm run check`, 1);
	assert.equal(fails(h).length, 1, "a failing run of an old command, or a failing batch, records nothing");
	assert.equal(await phase(), "locked", "red on the start itself is no red of the branch's own work");
	await bash(h, `cd ${r.wt} && npm test -- parser 2>&1 > /tmp/log`, 1);
	assert.equal(fails(h).length, 2);
	const entry = (fails(h).at(-1) as { data: { heads: Array<{ sha: string }>; exitCode: number } }).data;
	assert.equal(entry.heads[0].sha, red);
	assert.equal(entry.exitCode, 1);
	assert.equal(await phase(), "armed");
	const fix = r.commit("fix");
	await bash(h, `cd ${r.wt} && npm test && npm run check`);
	assert.equal(await phase(), "shown");
	const done = await complete(h);
	assert.equal(done.isError, undefined, text(done));
	assert.ok(text(done).includes(fix.slice(0, 12)), text(done));
});

test("green without the red run of a new command is refused, naming it", async (t) => {
	const r = repo(t);
	const h = await launched(r, { check: { commands: ["npm test"], new: [0] } });
	r.commit("test and fix together");
	await bash(h, `cd ${r.wt} && npm test`);
	const refused = await complete(h);
	assert.equal(refused.isError, true);
	assert.match(text(refused), /its new command "npm test" has no witnessed failing run on a commit of the branch's own work up to the head/);
});

test("a red run shows on a detached checkout of an earlier commit; a monitor's failing exit records it too", async (t) => {
	const r = repo(t);
	const h = await launched(r, { check: { commands: ["npm test"], new: [0] } });
	const red = r.commit("red test");
	r.commit("fix");
	const detached = join(r.dir, "detached");
	git(r.main, "worktree", "add", "-q", "--detach", detached, red);
	await h.fire("tool_call", { toolName: "MonitorCreate", toolCallId: "mon-1", input: { command: `cd ${detached} && npm test` } });
	h.emit("monitor:started", { monitorId: "m1", command: `cd ${detached} && npm test` });
	h.emit("monitor:finished", { monitorId: "m1", status: "error", exitCode: 1 });
	for (let i = 0; i < 50 && fails(h).length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(fails(h).length, 1);
	assert.equal((fails(h)[0] as { data: { heads: Array<{ sha: string }> } }).data.heads[0].sha, red);
	await bash(h, `cd ${r.wt} && npm test`);
	const done = await complete(h);
	assert.equal(done.isError, undefined, text(done));
});

test("a bound check re-anchors once before its first witnessed run, never after", async (t) => {
	const r = repo(t);
	const h = await launched(r, { check: { commands: ["npm test"] } });
	const typo = await h.call({ action: "update", id: 1, check: { commands: ["npm run typecheck"], reanchor: { why: "typo" } } });
	assert.equal(typo.isError, true, "the re-anchored command must exist in the bound repository");
	assert.match(text(typo), /closest: `npm run check`/);
	const ok = await h.call({ action: "update", id: 1, check: { commands: ["npm run check"], reanchor: { why: "the gate is check" } } });
	assert.equal(ok.isError, undefined, text(ok));
	const h2 = await launched(r, { check: { commands: ["npm test"] } });
	await bash(h2, `cd ${r.wt} && npm test`);
	const late = await h2.call({ action: "update", id: 1, check: { commands: ["npm run check"], reanchor: { why: "late" } } });
	assert.equal(late.isError, true);
	assert.match(text(late), /its check's command was already witnessed \(".*npm test" at .*\); a re-anchor is allowed only before the first witnessed run/);
});

test("a legacy prose anchor on a bound todo reads as verdict-only and completes on its recorded verdict", async (t) => {
	const r = repo(t);
	const h = await launched(r, { anchor: "the reader test passes" });
	const head = r.commit("draft");
	assert.equal((await complete(h)).isError, true);
	const done = await complete(h, { verdict: { index: 0, who: "reader", result: "pass", head } });
	assert.equal(done.isError, undefined, text(done));
	assert.deepEqual((last(h).check as { verdicts: unknown }).verdicts, [{ kind: "other", text: "the reader test passes" }]);
});

/** Add a todo whose `npm test` is new and take it in progress, as a main that takes a pool item does. */
async function take(h: Harness) {
	await h.call({ action: "create", subject: "Port the parser", check: { commands: ["npm test"], new: [0] } });
	await h.call({ action: "update", id: last(h).id, status: "in_progress" });
	return h;
}
const taken = (r: { main: string }) => take(load({ cwd: r.main }));

const NO_RED = /its new command "npm test" has no witnessed failing run on a commit of the branch's own work up to the head/;
const refused = async (h: Harness, id = 1) => assert.match(text(await complete(h, { id })), NO_RED);
async function completes(h: Harness, id = 1) {
	const done = await complete(h, { id });
	assert.equal(done.isError, undefined, text(done));
}
const redEntries = (h: Harness) => fails(h).map((e) => (e as { data: { uids?: string[]; heads: Array<Record<string, unknown>> } }).data);

/** Take a todo in the main checkout, then do each step of `order` in a new worktree on `feat/y`, made by the step `on:<base>`. */
async function drive(t: TestContext, order: string) {
	const r = repo(t);
	const h = await taken(r);
	const wt = join(r.dir, "y");
	const commit = (cwd: string) => git(cwd, "commit", "-q", "--allow-empty", "-m", "work");
	const user = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
	const steps: Record<string, (arg: string) => unknown> = {
		on: (base) => git(r.main, "worktree", "add", "-q", "--no-track", "-b", "feat/y", wt, base),
		pull: () => commit(r.main),
		commit: () => commit(wt),
		// `origin/HEAD` stays on main while the work goes to develop; or a clone's own main is behind.
		develop: () => (git(r.main, "update-ref", "refs/remotes/origin/HEAD", "main"), git(r.main, "branch", "develop", "feat/x"), git(r.main, "worktree", "remove", r.wt), git(r.main, "branch", "-qD", "feat/x")),
		behind: () => (git(r.main, "update-ref", "refs/remotes/origin/main", "feat/x"), git(r.main, "worktree", "remove", r.wt), git(r.main, "branch", "-qD", "feat/x")),
		launch: () => launchInto(h, wt),
		red: (code) => bash(h, `cd ${wt} && npm test`, Number(code || 1)),
		green: (args) => bash(h, `cd ${wt} && npm test${args && ` -- ${args}`}`),
		merge: () => git(r.main, "merge", "-q", "--ff-only", "feat/y"),
		at: async (rev) => (git(wt, "checkout", "-q", "--detach", rev), await bash(h, `cd ${wt} && npm test`, 1), git(wt, "checkout", "-q", "feat/y")),
		revert: () => git(wt, ...user, "revert", "--no-edit", "HEAD"),
		fix: () => (writeFileSync(join(wt, "fix.txt"), "x"), git(wt, "add", "."), commit(wt)),
		refused: () => refused(h),
	};
	for (const step of order.split(" ")) await steps[step.split(":")[0]](step.split(":")[1] ?? "");
	return { r, h, wt };
}

for (const [why, order] of [
	["a red between the claim and a launch after the fix", "on:main commit red commit green launch green"],
	["a green of another selection on the red's commit first", "on:main launch commit green:other.test.ts red commit green"],
	["no red at all, then the refusal's way out", "on:main commit fix launch green refused revert red revert green"],
]) test(`completes: ${why}`, async (t) => completes((await drive(t, order)).h));

for (const [why, order, reds] of [
	["a probe on the commit a stacked branch was made from", "on:feat/x launch red commit green", 1],
	["the same probe before the launch", "on:feat/x red commit launch green", 1],
	["a probe on a branch from develop, with origin/HEAD on main", "develop on:develop launch red commit green", 1],
	["a probe on a branch from origin/main, with the local main behind", "behind on:origin/main red commit launch green", 1],
	["a probe on a commit pulled after the todo began", "pull on:main red commit launch green", 1],
	["after a merge, runs on an old commit and on one the branch merged", "on:main commit commit launch green merge refused at:main~2 at:main~1", 2],
	["exit codes 127 and 126, where the command did not run", "on:main commit red:127 red:126 commit launch green", 2],
] as const) test(`refused: ${why}`, async (t) => {
	const { h } = await drive(t, order);
	assert.equal(fails(h).length, reds);
	await refused(h);
});

test("the refusal names the way out, and the ledger's entries say what a red is worth", async (t) => {
	const { r, h, wt } = await drive(t, "on:main commit fix launch green");
	const { boundBranch, began } = last(h).metadata as Record<string, Record<string, string>>;
	assert.equal(boundBranch.start, git(wt, "rev-parse", "HEAD"), "the binding's own start is the branch's head, as before");
	assert.deepEqual([began.repo, began.sha], [boundBranch.repo, git(r.main, "rev-parse", "main")]);
	await bash(h, `cd ${wt} && npm test 2>&1 | tail -5`, 1);
	await h.call({ action: "update", id: 1, evidence: [{ command: "npm test", result: "fail", sha: git(wt, "rev-parse", "HEAD~1") }] });
	const why = text(await complete(h));
	assert.match(why, NO_RED, "a piped run and typed evidence are no witnessed red");
	assert.match(why, /If the fix is already in, commit a revert of it that keeps the test \(git revert <fix>\), run the command there \(red\), revert that commit, and run it again \(green\)/);
	await bash(h, `cd ${wt} && npm test`, 1);
	assert.deepEqual(redEntries(h).map(({ uids, heads }) => ({ uids, heads })), [{ uids: [last(h).uid], heads: [{ repo: boundBranch.repo, ref: "feat/y", sha: boundBranch.start, unshared: true }] }]);
	assert.match(text(await h.call({ action: "get", id: 1 })), /^Check #1 \(shown, .*\n  run:    npm test  \[new: red seen; green on head\]/m);
});

test("one todo's red closes no other on the same branch", async (t) => {
	const r = repo(t);
	const h = await taken(r);
	await launchInto(h, r.wt);
	r.commit("red test");
	await bash(h, `cd ${r.wt} && npm test`, 1);
	r.commit("fix");
	await bash(h, `cd ${r.wt} && npm test`);
	await completes(h);
	await take(h);
	await launchInto(h, r.wt);
	r.commit("more, with no failing test");
	await bash(h, `cd ${r.wt} && npm test`);
	await refused(h, 2);
	// Not even with a binding made by hand, which has no start.
	await take(h);
	await h.call({ action: "update", id: 3, metadata: { boundBranch: { repo: r.wt, ref: "feat/x" } } });
	await bash(h, `cd ${r.wt} && npm test`);
	await refused(h, 3);
});

test("a failing run that shows no red leaves the one re-anchor; one that does uses it up", async (t) => {
	const reanchor = (h: Harness) => h.call({ action: "update", id: 1, check: { commands: ["npm run check"], new: [0], reanchor: { why: "mistyped" } } });
	for (const shows of [false, true]) {
		const { h } = await drive(t, `on:main ${shows ? "commit " : ""}red launch`);
		assert.equal(fails(h).length, 1);
		const result = await reanchor(h);
		if (shows) assert.match(text(result), /already witnessed/);
		else assert.equal(result.isError, undefined, text(result));
	}
});

test("only the ledger writes where a todo began, once per repository", async (t) => {
	const r = repo(t);
	const h = await taken(r);
	const began = () => (last(h).metadata as { began?: { sha: string } }).began;
	const first = began();
	for (const value of [null, { ...first, sha: r.start }]) {
		assert.match(text(await h.call({ action: "update", id: 1, metadata: { began: value } })), /metadata\.began is recorded by the ledger/);
	}
	assert.match(text(await h.call({ action: "create", tasks: [{ subject: "b", metadata: { began: first } }] })), /metadata\.began is recorded by the ledger/);
	git(r.main, "commit", "-q", "--allow-empty", "-m", "later");
	await h.call({ action: "update", id: 1, status: "pending" });
	await h.call({ action: "update", id: 1, status: "in_progress" });
	assert.deepEqual(began(), first);
	// An import carries it, and marks a todo that arrives in progress without one.
	const file = join(r.dir, "list.json");
	const { tasks: [task], ...snapshot } = snapshots(h.branch).at(-1)!;
	for (const [metadata, sha] of [[task.metadata, first!.sha], [{}, git(r.main, "rev-parse", "HEAD")]] as const) {
		writeFileSync(file, JSON.stringify({ ...snapshot, tasks: [{ ...task, metadata }] }));
		const into = load({ cwd: r.main });
		const result = await into.call({ action: "import", path: file });
		assert.equal(result.isError, undefined, text(result));
		assert.equal((last(into).metadata as { began: { sha: string } }).began.sha, sha);
	}
	const outside = await taken({ main: r.dir });
	assert.equal(last(outside).metadata, undefined, "outside a repository nothing is kept");
});

test("a red on another branch, in another repository, or on an unclean checkout does not count", async (t) => {
	const { r, h } = await drive(t, "on:main commit red");
	await bash(h, `cd ${repo(t).wt} && npm test`, 1);
	assert.equal(fails(h).length, 2);
	r.commit("red test");
	writeFileSync(join(r.wt, "scratch.txt"), "x");
	assert.match(await bash(h, `cd ${r.wt} && npm test`, 1), /Todo witness: not witnessed: .* has uncommitted changes or untracked files/);
	assert.doesNotMatch(await bash(h, `cd ${r.wt} && npm test`), /Todo witness/, "a pass proves nothing yet, so there is nothing to explain");
	rmSync(join(r.wt, "scratch.txt"));
	r.commit("fix");
	await launchInto(h, r.wt);
	await bash(h, `cd ${r.wt} && npm test`);
	assert.equal(fails(h).length, 2);
	await refused(h);
});

test("entries 0.23.0 wrote read as before: a red after the binding's start counts, one before it does not", async (t) => {
	const r = repo(t);
	const h = await taken(r);
	const early = r.commit("red test");
	const fix = r.commit("fix");
	const binding = await launchInto(h, r.wt);
	const old = (sha: string, customType: string, extra = {}) =>
		h.branch.push({ type: "custom", customType, data: { v: 1, session: h.sessionId, toolCallId: `old-${sha}-${customType}`, at: new Date().toISOString(), command: "npm test", checkout: r.wt, heads: [{ repo: binding.repo, ref: "feat/x", sha }], ...extra } });
	old(early, "todo/witness-fail", { exitCode: 1 });
	old(fix, "todo/witness");
	await refused(h);
	old(r.commit("second red test"), "todo/witness-fail", { exitCode: 1 });
	old(r.commit("second fix"), "todo/witness");
	await completes(h);
});

test("a monitor's red started before the binding settles into a witness that counts after it", async (t) => {
	const r = repo(t);
	const manager = SessionManager.create(r.main, join(r.dir, "sessions"));
	// Pi writes the session file from the first assistant message on.
	manager.appendMessage({
		role: "assistant", content: [{ type: "text", text: "ok" }], api: "openai-responses", provider: "test", model: "test", stopReason: "stop", timestamp: Date.now(),
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	});
	const h = load({ cwd: r.main, manager });
	await h.fire("session_start", { reason: "startup" });
	await take(h);
	r.commit("red test");
	const command = `cd ${r.wt} && npm test`;
	const waitId = "monitor:6668230d-d680-41c2-afba-f3629a310cf4";
	await h.fire("tool_call", { toolName: "MonitorCreate", toolCallId: "mon-kept", input: { command } });
	h.emit("monitor:started", { monitorId: "kept", waitId, command });
	await launchInto(h, r.wt);
	h.emit("monitor:finished", { monitorId: "kept", waitId, status: "error", exitCode: 1 });
	for (let i = 0; i < 150 && fails(h).length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
	assert.deepEqual(redEntries(h)[0].uids, [last(h).uid]);
	assert.match(text(await h.call({ action: "get", id: 1 })), /\[new: red seen\]/);
});

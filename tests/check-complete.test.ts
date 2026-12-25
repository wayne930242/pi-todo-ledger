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

const last = (h: Harness) => snapshots(h.branch).at(-1)!.tasks[0] as Record<string, unknown>;
const fails = (h: Harness) => h.branch.filter((e) => (e as { customType?: string }).customType === "todo/witness-fail");

/** Create a todo in the main checkout with `fields` and launch a child for it into the worktree, which binds it with a start. */
async function launched(r: ReturnType<typeof repo>, fields: Record<string, unknown>) {
	const h = load({ cwd: r.main });
	await h.call({ action: "create", subject: "Port the parser", ...fields });
	const item = last(h).uid as string;
	await h.fire("tool_call", { toolName: "subagent", toolCallId: "launch", input: { item, cwd: r.wt } });
	await h.fire("tool_result", {
		toolName: "subagent", toolCallId: "launch", input: { item, cwd: r.wt },
		details: { id: "run-1", name: "worker", status: "started", item }, content: [{ type: "text", text: "started" }], isError: false,
	});
	assert.equal((last(h).metadata as { boundBranch: { start: string } }).boundBranch.start, r.start);
	return h;
}

let calls = 0;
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
	await bash(h, `cd ${r.main} && npm test`, 1);
	assert.equal(fails(h).length, 1, "a failing run on the base's commit is recorded");
	const red = r.commit("red test");
	await bash(h, `cd ${r.wt} && npm run check`, 1);
	await bash(h, `cd ${r.wt} && npm test && npm run check`, 1);
	assert.equal(fails(h).length, 1, "a failing run of an old command, or a failing batch, records nothing");
	assert.equal(await phase(), "locked", "red on a commit of the base is no red of the branch's own work");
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

/** Launch a reviewer on the todo into `dir`, which binds the todo to the branch checked out there, starting at its head. */
async function launchInto(h: Harness, dir: string) {
	const item = last(h).uid as string;
	const input = { item, cwd: dir };
	await h.fire("tool_call", { toolName: "subagent", toolCallId: "review", input });
	await h.fire("tool_result", {
		toolName: "subagent", toolCallId: "review", input,
		details: { id: "run-9", name: "reviewer", status: "started", item }, content: [{ type: "text", text: "started" }], isError: false,
	});
	return (last(h).metadata as { boundBranch: { repo: string; ref: string; start: string } }).boundBranch;
}

/** An unbound todo in progress whose `npm test` is new, as a main that takes a pool item has it. */
async function taken(r: ReturnType<typeof repo>) {
	const h = load({ cwd: r.main });
	await h.call({ action: "create", subject: "Port the parser", check: { commands: ["npm test"], new: [0] } });
	await h.call({ action: "update", id: 1, status: "in_progress" });
	return h;
}

/** A separate checkout of `commit`, as `git worktree add` makes it. */
function checkoutOf(r: ReturnType<typeof repo>, commit: string, name = "earlier") {
	const dir = join(r.dir, name);
	git(r.main, "worktree", "add", "-q", "--detach", dir, commit);
	return dir;
}

const redHeads = (h: Harness) => fails(h).flatMap((e) => (e as { data: { heads: Array<Record<string, unknown>> } }).data.heads);
const NO_RED = /its new command "npm test" has no witnessed failing run on a commit of the branch's own work up to the head/;

test("a red run witnessed before a late launch binds the todo counts once it is bound", async (t) => {
	const r = repo(t);
	const h = await taken(r);
	const red = r.commit("red test");
	await bash(h, `cd ${r.wt} && npm test`, 1);
	const fix = r.commit("fix");
	const binding = await launchInto(h, r.wt);
	assert.equal(binding.start, fix, "the binding comes after the fix");
	assert.deepEqual(redHeads(h), [{ repo: binding.repo, ref: "feat/x", sha: red, own: true }]);
	assert.match(text(await h.call({ action: "get", id: 1 })), /^Check #1 \(armed, .*\n  run:    npm test  \[new: red seen\]/m);
	await bash(h, `cd ${r.wt} && npm test`);
	const done = await complete(h);
	assert.equal(done.isError, undefined, text(done));
});

test("a monitor's red run before the binding counts too", async (t) => {
	const r = repo(t);
	const h = await taken(r);
	r.commit("red test");
	const command = `cd ${r.wt} && npm test`;
	await h.fire("tool_call", { toolName: "MonitorCreate", toolCallId: "mon-early", input: { command } });
	h.emit("monitor:started", { monitorId: "early", command });
	h.emit("monitor:finished", { monitorId: "early", status: "error", exitCode: 1 });
	for (let i = 0; i < 100 && fails(h).length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
	r.commit("fix");
	await launchInto(h, r.wt);
	await bash(h, command);
	const done = await complete(h);
	assert.equal(done.isError, undefined, text(done));
});

test("a todo bound after the fix, its red never witnessed, has the way out the refusal names", async (t) => {
	const r = repo(t);
	const h = await taken(r);
	const red = r.commit("red test");
	await bash(h, `cd ${r.wt}; npm test 2>&1 | tail -5`);
	const fix = r.commit("fix");
	const binding = await launchInto(h, r.wt);
	await bash(h, `cd ${r.wt} && npm test`);
	assert.equal(fails(h).length, 0, "a piped run in a chain is no witnessed red");
	const typed = await h.call({ action: "update", id: 1, evidence: [{ command: "npm test", result: "fail", sha: red }] });
	assert.equal(typed.isError, undefined, text(typed));
	const refused = await complete(h);
	assert.equal(refused.isError, true, "typed evidence is no witnessed red");
	assert.match(text(refused), NO_RED);
	assert.ok(text(refused).includes(`git -C '${binding.repo}' worktree add --detach <dir> <that commit>`), text(refused));
	const reanchor = await h.call({ action: "update", id: 1, check: { commands: ["npm test"], new: [], reanchor: { why: "drop new" } } });
	assert.match(text(reanchor), /already witnessed/, "the locked commands stay locked");
	await bash(h, `cd ${checkoutOf(r, red)} && npm test`, 1);
	assert.equal(git(r.wt, "rev-parse", "HEAD"), fix, "the bound branch did not move");
	const done = await complete(h);
	assert.equal(done.isError, undefined, text(done));
});

test("a todo bound on its red-test commit takes that commit's red run", async (t) => {
	const r = repo(t);
	const h = await taken(r);
	const red = r.commit("red test");
	assert.equal((await launchInto(h, r.wt)).start, red);
	await bash(h, `cd ${r.wt} && npm test`, 1);
	r.commit("fix");
	await bash(h, `cd ${r.wt} && npm test`);
	const done = await complete(h);
	assert.equal(done.isError, undefined, text(done));
});

test("after a merge, a red on the branch's earlier commit still counts, whether it ran before the merge or after", async (t) => {
	for (const when of ["before", "after"]) {
		const r = repo(t);
		const h = await taken(r);
		const red = r.commit("red test");
		if (when === "before") await bash(h, `cd ${r.wt} && npm test`, 1);
		r.commit("fix");
		await launchInto(h, r.wt);
		await bash(h, `cd ${r.wt} && npm test`);
		git(r.main, "merge", "-q", "--ff-only", "feat/x");
		if (when === "after") {
			assert.match(text(await complete(h)), NO_RED);
			await bash(h, `cd ${checkoutOf(r, red)} && npm test`, 1);
		}
		const done = await complete(h);
		assert.equal(done.isError, undefined, `${when}: ${text(done)}`);
	}
});

test("a red on a commit the base already held does not count, before the binding, on its start, or once merged", async (t) => {
	const r = repo(t);
	const wt = join(r.dir, "fresh");
	git(r.main, "worktree", "add", "-q", "-b", "feat/y", wt);
	const h = await taken(r);
	await bash(h, `cd ${wt} && npm test`, 1);
	const { start } = await launchInto(h, wt);
	assert.equal(start, git(r.main, "rev-parse", "main"));
	await bash(h, `cd ${wt} && npm test`, 1);
	assert.deepEqual(redHeads(h).map((x) => [x.sha, x.own]), [[start, undefined], [start, undefined]]);
	git(wt, "commit", "-q", "--allow-empty", "-m", "test and fix together");
	await bash(h, `cd ${checkoutOf(r, start)} && npm test`, 1);
	await bash(h, `cd ${wt} && npm test`);
	assert.match(text(await complete(h)), NO_RED);
	git(r.main, "merge", "-q", "--ff-only", "feat/y");
	assert.match(text(await complete(h)), NO_RED, "a merge does not make them count");
});

test("a red on a commit outside the bound branch does not count", async (t) => {
	const r = repo(t);
	const h = await taken(r);
	git(r.main, "worktree", "add", "-q", "-b", "feat/other", join(r.dir, "other"), r.start);
	git(join(r.dir, "other"), "commit", "-q", "--allow-empty", "-m", "elsewhere");
	await bash(h, `cd ${join(r.dir, "other")} && npm test`, 1);
	r.commit("test and fix together");
	await launchInto(h, r.wt);
	await bash(h, `cd ${join(r.dir, "other")} && npm test`, 1);
	assert.equal(fails(h).length, 2);
	await bash(h, `cd ${r.wt} && npm test`);
	assert.match(text(await complete(h)), NO_RED);
});

test("a red on an unclean checkout does not count, before the binding or after, and the result says why", async (t) => {
	const r = repo(t);
	const h = await taken(r);
	const red = r.commit("red test");
	writeFileSync(join(r.wt, "scratch.txt"), "x");
	assert.match(await bash(h, `cd ${r.wt} && npm test`, 1), /Todo witness: not witnessed: .* has uncommitted changes or untracked files/);
	assert.doesNotMatch(await bash(h, `cd ${r.wt} && npm test`), /Todo witness/, "a pass proves nothing yet, so there is nothing to explain");
	rmSync(join(r.wt, "scratch.txt"));
	r.commit("fix");
	await launchInto(h, r.wt);
	const dirty = checkoutOf(r, red);
	writeFileSync(join(dirty, "scratch.txt"), "x");
	await bash(h, `cd ${dirty} && npm test`, 1);
	assert.equal(fails(h).length, 0);
	await bash(h, `cd ${r.wt} && npm test`);
	assert.match(text(await complete(h)), NO_RED);
});

test("a red after the green on the same commit does not count; one before it does", async (t) => {
	const r = repo(t);
	const h = await launched(r, { check: { commands: ["npm test"], new: [0] } });
	r.commit("test and fix together");
	await bash(h, `cd ${r.wt} && npm test`);
	await bash(h, `cd ${r.wt} && npm test`, 1);
	assert.equal(fails(h).length, 1);
	assert.match(text(await complete(h)), NO_RED);
	assert.match(text(await h.call({ action: "get", id: 1 })), /^Check #1 \(locked/m);
	const other = repo(t);
	const h2 = await launched(other, { check: { commands: ["npm test"], new: [0] } });
	other.commit("needs the service");
	await bash(h2, `cd ${other.wt} && npm test`, 1);
	await bash(h2, `cd ${other.wt} && npm test`);
	const done = await complete(h2);
	assert.equal(done.isError, undefined, text(done));
});

test("an unbound todo's pass, and a command that is not new, are no witnesses; a red elsewhere is no red here", async (t) => {
	const r = repo(t);
	const h = load({ cwd: r.main });
	await h.call({ action: "create", subject: "Port the parser", check: { commands: ["npm test", "npm run check"], new: [0] } });
	r.commit("work");
	await bash(h, `cd ${r.wt} && npm test`);
	await bash(h, `cd ${r.wt} && npm run check`, 1);
	assert.equal(h.branch.filter((e) => /^todo\/witness/.test((e as { customType?: string }).customType ?? "")).length, 0);
	const elsewhere = repo(t);
	await bash(h, `cd ${elsewhere.wt} && npm test`, 1);
	await launchInto(h, r.wt);
	await bash(h, `cd ${r.wt} && npm test`);
	await bash(h, `cd ${r.wt} && npm run check`);
	assert.match(text(await complete(h)), NO_RED);
});

test("entries 0.23.0 wrote read as before: a red after the start counts, one before it does not", async (t) => {
	const r = repo(t);
	const h = await taken(r);
	const early = r.commit("red test");
	const fix = r.commit("fix");
	const binding = await launchInto(h, r.wt);
	const old = (sha: string, customType: string, extra = {}) =>
		h.branch.push({ type: "custom", customType, data: { v: 1, session: h.sessionId, toolCallId: `old-${sha}-${customType}`, at: new Date().toISOString(), command: "npm test", checkout: r.wt, heads: [{ repo: binding.repo, ref: "feat/x", sha }], ...extra } });
	old(early, "todo/witness-fail", { exitCode: 1 });
	old(fix, "todo/witness");
	assert.match(text(await complete(h)), NO_RED);
	const later = r.commit("second red test");
	old(later, "todo/witness-fail", { exitCode: 1 });
	old(r.commit("second fix"), "todo/witness");
	const done = await complete(h);
	assert.equal(done.isError, undefined, text(done));
});

test("a red before a binding made by hand counts, whichever path of the repository the binding names", async (t) => {
	const r = repo(t);
	const h = await taken(r);
	r.commit("red test");
	await bash(h, `cd ${r.wt} && npm test`, 1);
	r.commit("fix");
	await h.call({ action: "update", id: 1, metadata: { boundBranch: { repo: r.wt, ref: "feat/x" } } });
	await bash(h, `cd ${r.wt} && npm test`);
	const done = await complete(h);
	assert.equal(done.isError, undefined, text(done));
});

test("before the binding, a red on a detached checkout names no branch and is not recorded", async (t) => {
	const r = repo(t);
	const h = await taken(r);
	const red = r.commit("red test");
	await bash(h, `cd ${checkoutOf(r, red)} && npm test`, 1);
	assert.equal(fails(h).length, 0);
});

test("a monitor's red start recorded before the binding settles into a witness after it", async (t) => {
	const r = repo(t);
	const manager = SessionManager.create(r.main, join(r.dir, "sessions"));
	// Pi writes the session file from the first assistant message on.
	manager.appendMessage({
		role: "assistant", content: [{ type: "text", text: "ok" }], api: "openai-responses", provider: "test", model: "test", stopReason: "stop", timestamp: Date.now(),
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	});
	const h = load({ cwd: r.main, manager });
	await h.fire("session_start", { reason: "startup" });
	await h.call({ action: "create", subject: "Port the parser", check: { commands: ["npm test"], new: [0] } });
	const red = r.commit("red test");
	const command = `cd ${r.wt} && npm test`;
	const waitId = "monitor:6668230d-d680-41c2-afba-f3629a310cf4";
	await h.fire("tool_call", { toolName: "MonitorCreate", toolCallId: "mon-kept", input: { command } });
	h.emit("monitor:started", { monitorId: "kept", waitId, command });
	assert.equal(h.branch.filter((e) => (e as { customType?: string }).customType === "todo/monitor-start").length, 1);
	const { repo: shared } = await launchInto(h, r.wt);
	h.emit("monitor:finished", { monitorId: "kept", waitId, status: "error", exitCode: 1 });
	for (let i = 0; i < 150 && fails(h).length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
	assert.deepEqual(redHeads(h), [{ repo: shared, ref: "feat/x", sha: red, own: true }]);
	assert.match(text(await h.call({ action: "get", id: 1 })), /\[new: red seen\]/);
});

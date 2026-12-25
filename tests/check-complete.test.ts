import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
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

/** A todo of `r` whose check is a new `npm test`, bound at the branch's tip: the test and the fix are in already, in one commit or two. */
async function boundLate(r: ReturnType<typeof repo>, commits: string[][]) {
	for (const files of commits) {
		for (const file of files) writeFileSync(join(r.wt, file), file);
		git(r.wt, "add", ...files);
		git(r.wt, "commit", "-q", "-m", files.join(" and "));
	}
	return launched({ ...r, start: git(r.wt, "rev-parse", "HEAD") }, { check: { commands: ["npm test"], new: [0] } });
}

test("a todo bound after its fix is refused with a way out that completes it as written", async (t) => {
	for (const together of [false, true]) {
		const r = repo(t);
		const h = await boundLate(r, together ? [["parser.test.ts", "parser.ts"]] : [["parser.test.ts"], ["parser.ts"]]);
		const fix = git(r.wt, "rev-parse", "HEAD");
		await bash(h, `cd ${r.wt} && npm test`);
		const refused = text(await complete(h));
		assert.ok(refused.includes("commit your other work first; if a step fails, git revert --abort and stop: git revert"), refused);
		if (together) {
			assert.ok(refused.includes("git revert -n <fix>, git checkout HEAD -- <test files>, commit"), refused);
			git(r.wt, "revert", "-n", fix);
			git(r.wt, "checkout", "HEAD", "--", "parser.test.ts");
			git(r.wt, "commit", "-q", "-m", "the fix out");
		} else {
			assert.ok(refused.includes("git revert <fix>, run the command (red), revert that commit, run it again (green)"), refused);
			git(r.wt, "revert", "--no-edit", fix);
		}
		assert.deepEqual([existsSync(join(r.wt, "parser.test.ts")), existsSync(join(r.wt, "parser.ts"))], [true, false], "the test stays, the fix is out");
		await bash(h, `cd ${r.wt} && npm test`, 1);
		git(r.wt, "revert", "--no-edit", "HEAD");
		assert.ok(existsSync(join(r.wt, "parser.ts")));
		await bash(h, `cd ${r.wt} && npm test`);
		const done = await complete(h);
		assert.equal(done.isError, undefined, text(done));
	}
});

test("a command the shell could not run or find is no red", async (t) => {
	for (const [exit, shows] of [[126, false], [127, false], [2, true]] as const) {
		const r = repo(t);
		const h = await launched(r, { check: { commands: ["npm test"], new: [0] } });
		r.commit("red test");
		await bash(h, `cd ${r.wt} && npm test`, exit);
		r.commit("fix");
		await bash(h, `cd ${r.wt} && npm test`);
		assert.equal((await complete(h)).isError === undefined, shows, `exit ${exit}`);
	}
});

test("a command the shell never ran leaves the re-anchor open, and the refusal names its exit code", async (t) => {
	const r = repo(t);
	const h = await launched(r, { check: { commands: ["npm test"], new: [0] } });
	r.commit("work");
	await bash(h, `cd ${r.wt} && npm test`, 127);
	await bash(h, `cd ${r.wt} && npm test`);
	const refused = text(await complete(h));
	assert.ok(refused.includes('Its run of "npm test" with exit 127 does not count: the shell could not run the command.'), refused);
	const r2 = repo(t);
	const h2 = await launched(r2, { check: { commands: ["npm test"] } });
	await bash(h2, `cd ${r2.wt} && npm test`, 127);
	const ok = await h2.call({ action: "update", id: 1, check: { commands: ["npm run check"], reanchor: { why: "npm was not on the path" } } });
	assert.equal(ok.isError, undefined, text(ok));
});

test("the refusal names the command the shell never ran, and only a run on the todo's own branch", async (t) => {
	const r = repo(t);
	const h = await launched(r, { check: { commands: ["npm test", "npm run check"], new: [0, 1] } });
	r.commit("work");
	const other = join(r.dir, "other");
	git(r.main, "worktree", "add", "-q", "-b", "feat/y", other, "feat/x");
	git(other, "commit", "-q", "--allow-empty", "-m", "other work");
	await bash(h, `cd ${other} && npm test`, 127);
	await bash(h, `cd ${r.wt} && npm run check`, 126);
	await bash(h, `cd ${r.wt} && npm test && npm run check`);
	const refused = text(await complete(h));
	assert.ok(refused.includes('its new commands "npm test" and "npm run check" have no witnessed failing run'), refused);
	assert.ok(refused.includes("run each alone, failing"), refused);
	assert.ok(refused.includes('Its run of "npm run check" with exit 126 does not count'), refused);
	assert.ok(!refused.includes("exit 127"), refused);
});

test("a fix in two commits closes by reverting each, newest first, then the reverts", async (t) => {
	const r = repo(t);
	const h = await boundLate(r, [["parser.test.ts"], ["parser.ts"], ["lexer.ts"]]);
	await bash(h, `cd ${r.wt} && npm test`);
	const refused = text(await complete(h));
	assert.ok(refused.includes("revert each, newest first, then revert those reverts, newest first; a merge needs git revert -m 1"), refused);
	git(r.wt, "revert", "--no-edit", "HEAD", "HEAD~1");
	assert.equal(existsSync(join(r.wt, "parser.ts")), false);
	await bash(h, `cd ${r.wt} && npm test`, 1);
	git(r.wt, "revert", "--no-edit", "HEAD", "HEAD~1");
	assert.ok(existsSync(join(r.wt, "parser.ts")) && existsSync(join(r.wt, "lexer.ts")));
	await bash(h, `cd ${r.wt} && npm test`);
	const done = await complete(h);
	assert.equal(done.isError, undefined, text(done));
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

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { anchorParts, checkRun, parseRun, runsPart } from "../src/ledger/witness.ts";
import { load, snapshots, text, type Harness } from "./harness.ts";

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
	}).trim();

/** A repository on `main` with a linked worktree on `feat/x` two commits ahead. */
function repo(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "ledger-witness-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const main = join(dir, "main");
	const wt = join(dir, "wt");
	execFileSync("git", ["init", "-q", "-b", "main", main]);
	writeFileSync(join(main, "tracked.txt"), "base\n");
	git(main, "add", "tracked.txt");
	git(main, "commit", "-q", "-m", "base");
	const base = git(main, "rev-parse", "HEAD");
	git(main, "worktree", "add", "-q", "-b", "feat/x", wt);
	const commit = (message: string) => {
		git(wt, "commit", "-q", "--allow-empty", "-m", message);
		return git(wt, "rev-parse", "HEAD");
	};
	commit("work 0");
	const head = commit("work 1");
	return { dir, main, wt, base, commit, head, gitDir: join(main, ".git") };
}

const last = (h: Harness) => snapshots(h.branch).at(-1)!.tasks[0];
const witnesses = (h: Harness) => h.branch.filter((e) => (e as { customType?: string }).customType === "todo/witness");

let calls = 0;
/** Pi's bash tool running `command` in this harness's session (its cwd) and finishing with `exit`; `during` runs between call and result. */
async function bash(h: Harness, command: string, exit = 0, during?: () => void) {
	const toolCallId = `bash-${++calls}`;
	await h.fire("tool_call", { toolName: "bash", toolCallId, input: { command } });
	during?.();
	const result = (await h.fire("tool_result", {
		toolName: "bash",
		toolCallId,
		input: { command },
		content: [{ type: "text", text: exit === 0 ? "ok" : `Command exited with code ${exit}` }],
		details: undefined,
		structuredContent: { output: "ok", truncated: false, exit_code: exit, wall_time_seconds: 0.1 },
		isError: exit !== 0,
	})) as { content: Array<{ text?: string }> } | undefined;
	return result ? result.content.map((c) => c.text ?? "").join("\n") : "";
}

/** One in-progress todo with `anchor`, bound by hand to `feat/x` of `repoPath`, in a session whose cwd is `repoPath`. */
async function bound(repoPath: string, anchor = "`npm test`", options: Parameters<typeof load>[0] = {}) {
	const h = load({ cwd: repoPath, ...options });
	await h.call({ action: "create", subject: "Port the parser", anchor });
	const r = await h.call({ action: "update", id: 1, status: "in_progress", metadata: { boundBranch: { repo: repoPath, ref: "feat/x" } } });
	assert.equal(r.isError, undefined, text(r));
	return h;
}

const complete = (h: Harness, command: string, sha: string) =>
	h.call({ action: "update", id: 1, status: "completed", evidence: [{ command, sha, result: "pass" }] });

test("hand-written passing evidence on the head, with no run, is refused", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	const r = await complete(h, "npm test", r0.head);
	assert.equal(r.isError, true, text(r));
	assert.ok(text(r).includes(`yourself in this session on the head ${r0.head}; relayed results do not count`), text(r));
	assert.equal(last(h).status, "in_progress");
});

test("a witnessed exit-0 run of the anchor on the head completes, whitespace aside", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	await bash(h, `cd ${r0.wt} &&  npm   test\n`);
	const record = witnesses(h).at(-1) as { data: Record<string, unknown> };
	assert.equal(record.data.session, h.sessionId);
	assert.equal(record.data.checkout, r0.wt);
	assert.deepEqual(record.data.heads, [{ repo: r0.wt, ref: "feat/x", sha: r0.head }]);
	const r = await complete(h, `cd ${r0.wt} && npm test`, r0.head.slice(0, 9));
	assert.equal(r.isError, undefined, text(r));
	assert.equal(last(h).status, "completed");
});

test("after reload a checkout-and-pipe explains the missing witness; a separate clean detached run counts", async (t) => {
	const r0 = repo(t);
	const sibling = join(r0.dir, "detached");
	git(r0.main, "worktree", "add", "-q", "--detach", sibling, r0.base);
	const original = await bound(r0.wt, "`npm run check`");
	await original.fire("session_shutdown", {});
	const h = load({ cwd: r0.dir, sessionId: original.sessionId, branch: original.branch });
	await h.fire("session_start", {});
	const change = `git checkout -q --detach ${r0.head}`;
	const note = await bash(h, `cd ${sibling} && ${change} && npm run check 2>&1 | tail -2`, 0,
		() => git(sibling, "checkout", "-q", "--detach", r0.head));
	assert.equal(witnesses(h).length, 0, "tail succeeding does not prove the check succeeded");
	assert.ok(note.includes(change), note);
	assert.match(note, /batch.*npm or pnpm/i);
	assert.equal(await bash(h, "echo 'unrelated command'"), "");
	await bash(h, `cd ${sibling} && npm run check`);
	const done = await complete(h, "npm run check", r0.head);
	assert.equal(done.isError, undefined, text(done));
	assert.ok(text(done).includes(sibling));
});

test("near-miss runs explain a different selector or a setup step without recording a witness", async (t) => {
	const r0 = repo(t);
	const selected = await bound(r0.wt, "`npm test -- tests/a.test.ts`");
	const batch = await bound(r0.wt);
	for (const [h, command, rejected, expected] of [[selected, "npm test -- tests/b.test.ts", "npm test -- tests/b.test.ts", "npm test -- tests/a.test.ts"], [batch, "npm ci && npm test", "npm ci", "npm test"]] as const) {
		const hint = await bash(h, command);
		assert.ok(hint.includes(`step "${rejected}"`), hint);
		assert.match(hint, /not witnessed:.*open bound.*anchor/i);
		assert.ok(hint.includes(expected), hint);
		assert.equal(witnesses(h).length, 0);
		assert.equal(await bash(h, 'grep -n "npm test" README.md'), "");
	}
	assert.equal(await bash(selected, "npm test -- tests/a.test.ts --reporter dot"), "", "extra arguments after a matching prefix are supported");
	assert.equal(witnesses(selected).length, 1);
});

test("the train-accept selector and check are witnessed separately only when their anchor is bound", async (t) => {
	const r = repo(t);
	const selector = "npm run test:one -- tests/train-accept.test.ts";
	const anchor = `\`${selector}\` and \`npm run check\``;
	const h = await bound(r.wt, "`npm test` and `npm run check`");
	await h.call({ action: "create", subject: "Acceptance", anchor });
	const run = (step: string) => bash(h, `cd ${r.wt} && ${step}`);
	const miss = await run(selector);
	assert.ok(miss.includes(`step "${selector}"`), miss);
	assert.match(miss, /open bound.*anchor/);
	assert.equal(witnesses(h).length, 0);
	const bind = await h.call({ action: "update", id: 2, metadata: { boundBranch: { repo: r.wt, ref: "feat/x" } } });
	assert.equal(bind.isError, undefined, text(bind));
	for (const step of [selector, "npm run check"]) assert.equal(await run(step), "");
	assert.equal(witnesses(h).length, 2);
	const done = await h.call({ action: "update", id: 2, status: "completed" });
	assert.equal(done.isError, undefined, text(done));
});

test("a batch cannot borrow its second step from another open anchor", async (t) => {
	const r = repo(t);
	const h = await bound(r.wt);
	await h.call({ action: "create", subject: "Check", anchor: "`pnpm check`", metadata: { boundBranch: { repo: r.wt, ref: "feat/x" } } });
	const hint = await bash(h, "npm test && pnpm check");
	assert.match(hint, /step "pnpm check".*open bound.*preceding steps/);
	assert.equal(witnesses(h).length, 0);
});

test("mention hints ignore arguments, quoted separators, comments and here-document text", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	for (const command of ['grep -n "npm test" README.md', 'grep -n "npm test" README.md | head', "echo 'find && npm test' | head", "echo ok # ignored ; npm test", "cat <<'EOF'\nnpm test\nEOF", "npm testing | tail"]) {
		assert.equal(await bash(h, command), "", command);
	}
	assert.equal(witnesses(h).length, 0);
});

test("mention hints are delivered once per command part per session for unsupported runs", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt, "`npm test` and `npm run check`");
	assert.match(await bash(h, "cd /somewhere && npm test | tail"), /not witnessed/);
	assert.equal(await monitor(h, "91", "npm test || true"), "");
	const second = await bash(h, "npm test; npm run check | tail");
	assert.match(second, /npm run check/);
	assert.equal(await bash(h, "npm run check | tee log"), "");
	assert.equal(witnesses(h).length, 0);
	const other = await bound(r0.wt);
	assert.match(await bash(other, 'npm test "$SELECTOR" | head'), /not witnessed/);
});

test("a failing run does not count", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	await bash(h, "npm test", 1);
	assert.equal(witnesses(h).length, 0, "a failed run is not recorded");
	const r = await complete(h, "npm test", r0.head);
	assert.equal(r.isError, true, text(r));
});

test("a run on an older head does not count after a new commit", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	await bash(h, "npm test");
	const newer = r0.commit("unverified fix");
	const old = await complete(h, "npm test", r0.head);
	assert.equal(old.isError, true, text(old));
	assert.ok(text(old).includes(newer), text(old));
	const claimed = await complete(h, "npm test", newer);
	assert.equal(claimed.isError, true, text(claimed));
	assert.match(text(claimed), /relayed results do not count/);
	await bash(h, "npm test");
	const done = await complete(h, "npm test", newer);
	assert.equal(done.isError, undefined, text(done));
});

test("a run in another session does not count, even on a branch copied from it", async (t) => {
	const r0 = repo(t);
	const worker = await bound(r0.wt);
	await bash(worker, "npm test");
	const main = await bound(r0.wt);
	const relayed = await complete(main, "npm test", r0.head);
	assert.equal(relayed.isError, true, "the worker's run is not the main's");
	const fork = load({ branch: [...worker.branch] });
	await fork.fire("session_start", {});
	const copied = await complete(fork, "npm test", r0.head);
	assert.equal(copied.isError, true, `a copied record names the session that ran it: ${text(copied)}`);
});

test("a command that does not run the anchor does not count", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt, "`npm test -- parser`");
	await bash(h, "npm run lint");
	const other = await complete(h, "npm run lint", r0.head);
	assert.equal(other.isError, true, text(other));
	assert.match(text(other), /witnessed no run of "npm run lint"/, "a run of no anchor command is not even recorded");
	assert.ok(text(other).includes("npm test -- parser"), text(other));
	const named = await complete(h, "npm test -- parser", r0.head);
	assert.equal(named.isError, true, "evidence naming a command that never ran");
	await bash(h, "npm test -- parser --reporter dot");
	const ran = await complete(h, "npm test -- parser --reporter dot", r0.head);
	assert.equal(ran.isError, undefined, text(ran));
});

test("only a lone run of the anchor's command counts: no chain, pipe, wrapper or help flag (R2-F003)", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	for (const command of ["npm test 2>&1 | tail -5", "set -o pipefail; npm test | tail -5", "npm test || true", "echo npm test", "npm test --help"]) {
		await bash(h, command);
		const r = await complete(h, command, r0.head);
		assert.equal(r.isError, true, command);
	}
	await bash(h, "npm test > /tmp/log 2>&1");
	const ok = await complete(h, "npm test", r0.head);
	assert.equal(ok.isError, undefined, `evidence may name the command without its redirections: ${text(ok)}`);
});

test("runsPart takes one leading cd and trailing redirections, then the part and extra arguments only", () => {
	const yes = ["npm test", "npm  test\n", "cd /x && npm test", "cd '/a b' && npm test 2>/dev/null", "npm test 2>&1", "npm test > log 2>&1", "npm test >>log", "npm test -- parser", "npm test -- -t 'nested input'"];
	const no = [
		"echo npm test", "true # npm test", "npm() { :; }; npm test", "alias npm=true; npm test", "trap 'exit 0' EXIT; npm test",
		"pnpm test", "npm test-not-really", "npm test --help", "npm test -h", "npm test --version",
		"npm test | tail -5", "set -o pipefail; npm test | tail", "npm test || true", "npm test; echo", "npm test && npm run check",
		"npm test &", "! npm test", "npm test $(true)", "npm test `true`", 'npm test "$X"', "(npm test)", "{ npm test; }",
		"cd a && cd b && npm test", "npm test\ntrue", "bash -c 'npm test'", "time npm test", "npm test |& cat", "X=1 npm test",
	];
	for (const command of yes) assert.equal(runsPart(command.replace(/\\n/g, "\n"), "npm test"), true, command);
	for (const command of no) assert.equal(runsPart(command.replace(/\\n/g, "\n"), "npm test"), false, command);
	assert.equal(runsPart("cd /x && npm test -- parser", "cd /y && npm test"), true, "a part's own leading cd is not part of the command");
	assert.equal(parseRun("cd /x && npm test 2>&1")?.core, "npm test");
});

test("an anchor with two commands needs a witnessed run of each on the same head", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt, "`npm test` and `npm run check` pass");
	await bash(h, "npm test && npm run check", 1);
	const chained = await complete(h, "npm test && npm run check", r0.head);
	assert.equal(chained.isError, true, "a failed chain witnesses neither command");
	await bash(h, "npm test");
	const one = await complete(h, "npm test", r0.head);
	assert.equal(one.isError, true, text(one));
	assert.match(text(one), /npm run check/);
	await bash(h, "npm run check");
	const both = await h.call({
		action: "update", id: 1, status: "completed",
		evidence: [{ command: "npm test", sha: r0.head, result: "pass" }, { command: "npm run check", sha: r0.head, result: "pass" }],
	});
	assert.equal(both.isError, undefined, text(both));
});

test("anchorParts takes code spans only (R3-F001)", () => {
	assert.deepEqual(anchorParts("`npm test` and `npm run check` pass"), ["npm test", "npm run check"]);
	assert.deepEqual(anchorParts("`FOO=1 ./scripts/check.sh` green"), ["FOO=1 ./scripts/check.sh"]);
	for (const prose of ["npm test", "npm test passes", "make sure tests pass", "go test ./... green", "Parser handles nested input"]) {
		assert.equal(anchorParts(prose), undefined, prose);
	}
	assert.equal(anchorParts(undefined), undefined);
});

const MUST_NAME = /its check's verdicts other \(.+\) are not recorded as passing/;

// Spec 2026-12-10-todo-anchor (Migration, Boss decision 3): a prose anchor reads as a verdict-only check, so the refusal asks for the
// verdict instead of a command in backticks; whatever ran, no run completes it.
test("a bound todo whose anchor names no command in backticks never completes, whatever ran (R3-F001)", async (t) => {
	const r0 = repo(t);
	for (const anchor of ["make sure tests pass", "npm test passes", "npm test"]) {
		const h = await bound(r0.wt, anchor);
		await bash(h, "npm test");
		await bash(h, "true");
		for (const command of ["npm test", "true"]) {
			const r = await complete(h, command, r0.head);
			assert.equal(r.isError, true, `${anchor}: ${command}`);
			assert.match(text(r), MUST_NAME, text(r));
		}
	}
});

test("metadata.witnessed cannot be written through todo", async (t) => {
	const r0 = repo(t);
	const forged = { session: "x", heads: [{ repo: r0.wt, ref: "feat/x", sha: r0.head }] };
	const h = load();
	const created = await h.call({ action: "create", subject: "Forge", metadata: { witnessed: [forged] } });
	assert.equal(created.isError, true, text(created));
	assert.match(text(created), /metadata\.witnessed refused/);
	await h.call({ action: "create", subject: "Plain" });
	const updated = await h.call({ action: "update", id: 1, metadata: { witnessed: [forged] } });
	assert.equal(updated.isError, true, text(updated));
	assert.match(text(updated), /metadata\.witnessed refused/);
});

test("the witnessed record survives a reload and replay", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	await bash(h, "npm test");
	const reloaded = load({ sessionId: h.sessionId, branch: h.branch });
	await reloaded.fire("session_start", {});
	const r = await complete(reloaded, "npm test", r0.head);
	assert.equal(r.isError, undefined, text(r));
});

test("an unbound todo completes on hand evidence, and its session's runs read no git", async () => {
	const h = load();
	await h.call({ action: "create", subject: "Plain", anchor: "npm test" });
	await bash(h, "npm test");
	assert.equal(witnesses(h).length, 0, "no open bound todo: nothing is recorded");
	const r = await complete(h, "made up", "0123456789abc");
	assert.equal(r.isError, undefined, text(r));
});

/** Run `body` with a `git` on PATH that kills itself when its arguments contain `match`. */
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

test("a run whose head cannot be read is not witnessed, and its result says so", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	const note = await withDyingGit(r0.dir, "--porcelain", () => bash(h, "npm test"));
	assert.match(note, /not witnessed/);
	assert.equal(witnesses(h).length, 0);
	const r = await complete(h, "npm test", r0.head);
	assert.equal(r.isError, true, text(r));
});

test("a launched branch merged into its base needs a witnessed run of a commit of its own work", async (t) => {
	const r0 = repo(t);
	const h = load({ cwd: r0.main });
	await h.call({ action: "create", subject: "Port", anchor: "`npm test`" });
	const item = last(h).uid as string;
	await h.fire("tool_call", { toolName: "subagent", toolCallId: "launch", input: { item, cwd: r0.wt } });
	await h.fire("tool_result", {
		toolName: "subagent", toolCallId: "launch", input: { item, cwd: r0.wt },
		details: { id: "run-1", name: "worker", status: "started", item }, content: [{ type: "text", text: "started" }], isError: false,
	});
	const work = r0.commit("work");
	git(r0.main, "merge", "-q", "--ff-only", "feat/x");
	git(r0.main, "commit", "-q", "--allow-empty", "-m", "later work on main");
	git(r0.wt, "merge", "-q", "--ff-only", "main");
	const hand = await complete(h, "npm test", work);
	assert.equal(hand.isError, true, `hand evidence on the merged work: ${text(hand)}`);
	git(r0.wt, "checkout", "-q", "-B", "feat/x", work);
	await bash(h, `cd ${r0.wt} && npm test`);
	git(r0.wt, "merge", "-q", "--ff-only", "main");
	const ok = await complete(h, "npm test", work);
	assert.equal(ok.isError, undefined, text(ok));
});

test("the completing update cannot swap the anchor of an open bound todo (R2-F002)", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	await bash(h, "git status");
	const swap = await h.call({ action: "update", id: 1, status: "completed", anchor: "reviewed", evidence: [{ command: "git status", sha: r0.head, result: "pass" }] });
	assert.equal(swap.isError, true, text(swap));
	assert.match(text(swap), /anchor/);
	assert.equal(last(h).status, "in_progress");
	const other = await h.call({ action: "update", id: 1, anchor: "git status" });
	assert.equal(other.isError, true, "another command is refused");
	assert.doesNotMatch(text(other), /backticks/);
	const ticks = await h.call({ action: "update", id: 1, anchor: "`npm test` passes on the head" });
	assert.equal(ticks.isError, undefined, `the same command in a code span stays allowed: ${text(ticks)}`);
	const missing = await complete(h, "git status", r0.head);
	assert.doesNotMatch(text(missing), /backticks/, "the refusal does not invite an anchor edit");
});

test("a bound anchor without a command may gain one once, then its commands stay (R3-F001)", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt, "npm test");
	const r = await h.call({ action: "update", id: 1, anchor: "`npm test`" });
	assert.equal(r.isError, undefined, text(r));
	assert.match(text(r), /anchor's command was set after binding: "npm test"/, "the gain shows on the update result (R4-F002)");
	const again = await h.call({ action: "update", id: 1, anchor: "`true`" });
	assert.equal(again.isError, true, text(again));
	const prose = await h.call({ action: "update", id: 1, anchor: "reviewed" });
	assert.equal(prose.isError, true, text(prose));
	await bash(h, "npm test");
	const done = await complete(h, "npm test", r0.head);
	assert.equal(done.isError, undefined, text(done));
	assert.ok(text(done).includes(`witnessed: "npm test" on ${r0.head.slice(0, 12)} in ${r0.wt}`), `the completion echoes the check used (R4-F002): ${text(done)}`);
});

// Boss decision 3: a prose anchor reads as a verdict-only check, which is legal on a bound todo; the launch says so, and how to name a
// command instead. A todo with no anchor or check is told it completes without one only while its branch gains no commits.
test("a launch that binds a todo whose anchor names no command says it reads as a verdict-only check (R3-F001)", async (t) => {
	const r0 = repo(t);
	const h = load({ cwd: r0.main });
	await h.call({ action: "create", subject: "Port", anchor: "tests pass" });
	const item = last(h).uid as string;
	await h.fire("tool_call", { toolName: "subagent", toolCallId: "launch", input: { item, cwd: r0.wt } });
	const result = (await h.fire("tool_result", {
		toolName: "subagent", toolCallId: "launch", input: { item, cwd: r0.wt },
		details: { id: "run-1", name: "worker", status: "started", item }, content: [{ type: "text", text: "started" }], isError: false,
	})) as { content: Array<{ text?: string }> };
	const said = result.content.map((c) => c.text ?? "").join("\n");
	assert.doesNotMatch(said, /anchor names no command in backticks/);
	assert.match(said, /reads as a verdict-only check/);
	assert.match(said, /once its verdict other \(tests pass\) is recorded as passing/);
	assert.match(said, /one command per (code span|entry)/);
	assert.ok(said.includes("feat/x"), said);

	const bare = load({ cwd: r0.main });
	await bare.call({ action: "create", subject: "Plan" });
	const plan = last(bare).uid as string;
	await bare.fire("tool_call", { toolName: "subagent", toolCallId: "launch", input: { item: plan, cwd: r0.wt } });
	const none = (await bare.fire("tool_result", {
		toolName: "subagent", toolCallId: "launch", input: { item: plan, cwd: r0.wt },
		details: { id: "run-2", name: "planner", status: "started", item: plan }, content: [{ type: "text", text: "started" }], isError: false,
	})) as { content: Array<{ text?: string }> };
	const told = none.content.map((c) => c.text ?? "").join("\n");
	assert.match(told, /has no check: it completes without one only while branch feat\/x gains no commits/);
});

test("a run counts only for the branch checked out where it ran (R2-F001)", async (t) => {
	const r0 = repo(t);
	const wt2 = join(r0.dir, "wt2");
	git(r0.main, "worktree", "add", "-q", "-b", "feat/y", wt2);
	git(wt2, "commit", "-q", "--allow-empty", "-m", "y1");
	const headY = git(wt2, "rev-parse", "HEAD");
	const h = load({ cwd: r0.main });
	await h.call({ action: "create", subject: "X", anchor: "`npm test`" });
	await h.call({ action: "create", subject: "Y", anchor: "`npm test`" });
	await h.call({ action: "update", id: 1, status: "in_progress", metadata: { boundBranch: { repo: r0.wt, ref: "feat/x" } } });
	await h.call({ action: "update", id: 2, status: "in_progress", metadata: { boundBranch: { repo: wt2, ref: "feat/y" } } });
	await bash(h, "npm test");
	assert.equal(witnesses(h).length, 0, "a run in the main checkout tests main, not a bound branch");
	await bash(h, `cd ${r0.wt} && npm test`);
	const y = await h.call({ action: "update", id: 2, status: "completed", evidence: [{ command: "npm test", sha: headY, result: "pass" }] });
	assert.equal(y.isError, true, `a run in X's worktree does not test Y: ${text(y)}`);
	const x = await h.call({ action: "update", id: 1, status: "completed", evidence: [{ command: "npm test", sha: r0.head, result: "pass" }] });
	assert.equal(x.isError, undefined, text(x));
	assert.deepEqual((witnesses(h).at(-1) as { data: { heads: unknown[] } }).data.heads, [{ repo: r0.wt, ref: "feat/x", sha: r0.head }]);
});

test("a run on uncommitted changes, or whose head moves while it runs, is not witnessed (R2-F001)", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	writeFileSync(join(r0.wt, "tracked.txt"), "changed\n");
	const dirty = await bash(h, "npm test");
	assert.match(dirty, /uncommitted changes/);
	git(r0.wt, "checkout", "--", "tracked.txt");
	let newer = "";
	const moved = await bash(h, "npm test", 0, () => (newer = r0.commit("committed during the run")));
	assert.match(moved, /moved/);
	assert.equal(witnesses(h).length, 0);
	await bash(h, "npm test");
	const r = await complete(h, "npm test", newer);
	assert.equal(r.isError, undefined, text(r));
});

test("an untracked file makes the checkout dirty; an ignored one does not (R3-F002)", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	writeFileSync(join(r0.wt, "new-module.ts"), "export {};\n");
	const untracked = await bash(h, "npm test");
	assert.match(untracked, /uncommitted changes/);
	assert.equal(witnesses(h).length, 0);
	rmSync(join(r0.wt, "new-module.ts"));
	writeFileSync(join(r0.gitDir, "info", "exclude"), "*.log\n");
	writeFileSync(join(r0.wt, "build.log"), "ignored\n");
	await bash(h, "npm test");
	const r = await complete(h, "npm test", r0.head);
	assert.equal(r.isError, undefined, `an ignored file leaves the checkout clean: ${text(r)}`);
});

/** A MonitorCreate call of `h`'s session starting monitor `id` on `command`, as pi-loop-monitor reports it on `pi.events`. */
async function monitor(h: Harness, id: string, command: string) {
	const toolCallId = `monitor-${id}`;
	await h.fire("tool_call", { toolName: "MonitorCreate", toolCallId, input: { command } });
	h.emit("monitor:started", { monitorId: id, command, timeout: 0, timestamp: Date.now() });
	const result = (await h.fire("tool_result", {
		toolName: "MonitorCreate", toolCallId, input: { command }, content: [{ type: "text", text: `Monitor #${id} started` }], isError: false,
	})) as { content: Array<{ text?: string }> } | undefined;
	return result ? result.content.map((c) => c.text ?? "").join("\n") : "";
}

/** Wait until `h`'s branch holds `count` witness entries, or a second passed. */
async function witnessed(h: Harness, count: number) {
	for (let i = 0; i < 100 && witnesses(h).length < count; i++) await new Promise((r) => setTimeout(r, 10));
	return witnesses(h).length;
}

test("a monitor this session started and that finished with exit 0 is witnessed (R2-F004)", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	const command = `cd ${r0.wt} && npm test`;
	await monitor(h, "41", command);
	h.emit("monitor:finished", { monitorId: "41", status: "stopped", reason: "manual" });
	await monitor(h, "42", command);
	h.emit("monitor:finished", { monitorId: "42", status: "error", exitCode: 1 });
	h.emit("monitor:started", { monitorId: "43", command, timeout: 0, timestamp: Date.now() });
	h.emit("monitor:finished", { monitorId: "43", status: "completed", exitCode: 0 });
	assert.equal(await witnessed(h, 1), 0, "a stopped or failed monitor, or one this session did not start, is not witnessed");
	const none = await complete(h, "npm test", r0.head);
	assert.match(text(none), /MonitorCreate/, "the refusal names the path for long checks");
	await monitor(h, "44", command);
	h.emit("monitor:finished", { monitorId: "44", status: "completed", exitCode: 0 });
	assert.equal(await witnessed(h, 1), 1);
	const record = witnesses(h)[0] as { data: Record<string, unknown> };
	assert.equal(record.data.monitorId, "44");
	assert.equal(record.data.session, h.sessionId);
	const r = await complete(h, "npm test", r0.head);
	assert.equal(r.isError, undefined, text(r));
});

test("a witnessed anchor on the head needs no matching hand-written evidence", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	await h.call({ action: "update", id: 1, evidence: [{ ref: "child:worker", command: "worker ran tests", sha: r0.head, result: "pass" }] });
	const close = () => h.call({ action: "update", id: 1, status: "completed" });
	assert.equal((await close()).isError, true);
	await bash(h, "npm test");
	const done = await close();
	assert.equal(done.isError, undefined, text(done));
	assert.match(text(done), /witnessed: "npm test"/);
	assert.equal((last(h).evidence as unknown[]).length, 1, "no evidence rewrite or duplicate");
});

test("an empty command or HEAD assertion without a check is not a run", () => {
	const pin = `test "$(git rev-parse HEAD)" = ${"a".repeat(40)}`;
	for (const command of ["", " ", pin, `cd ./wt && ${pin}`, `${pin} && `]) assert.equal(checkRun(command), undefined, command);
});

test("a literal HEAD pin witnesses one declared plain check regardless of its runner", async (t) => {
	const r = repo(t);
	const steps = ["uv run pytest tests/x", "dotnet test App.Tests", "./check.sh"];
	const h = await bound(r.wt, steps.map((s) => `\`${s}\``).join(" and "));
	const pin = `test "$(git rev-parse HEAD)" = ${r.head}`;
	for (const [i, step] of steps.entries()) {
		const cmd = `${i === 0 ? `cd ${r.wt} && ` : ""}${pin} && ${step}`;
		assert.equal(await bash(h, cmd), "", cmd);
		assert.equal(witnesses(h).length, i + 1, cmd);
	}
	const done = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(done.isError, undefined, text(done));
});

test("a pinned check cannot be a directory change, even if it was declared", async (t) => {
	const r = repo(t);
	for (const step of ["cd ./other", "pushd ./other", "popd +1"]) {
		const h = await bound(r.wt, `\`${step}\``);
		const hint = await bash(h, `test "$(git rev-parse HEAD)" = ${r.head} && ${step}`);
		assert.match(hint, /not witnessed:.*leading cd/);
		assert.equal(witnesses(h).length, 0);
	}
});

test("rejected checks identify the offending step and rule, and prove nothing", async (t) => {
	const r = repo(t);
	const pin = `test "$(git rev-parse HEAD)" = ${r.head}`;
	for (const [cmd, offender, rule] of [
		["npm test && uv run pytest", "uv run pytest", /batch.*npm or pnpm/i],
		[`${pin} && uv run pytest && npm test`, "uv run pytest", /batch.*npm or pnpm/i],
		[`${pin} && uv run something`, "uv run something", /open bound.*anchor/i],
		[`${pin} && uv run pytest > log`, "uv run pytest > log", /literal/i],
		[`${pin} && uv run pytest --help`, "--help", /help/i],
		[`${pin} && uv run pytest "$FILTER"`, "uv run pytest", /literal/i],
		[`cd wt && ${pin} && uv run pytest`, "cd wt", /cd.*path/i],
		[`cd $WT && ${pin} && uv run pytest`, "cd $WT", /cd.*path/i],
		[`${pin.slice(0, -1)} && uv run pytest`, r.head.slice(0, -1), /HEAD pin.*full/i],
		[`${pin.replace(r.head, r.base)} && uv run pytest`, r.base, /pin.*HEAD/i],
		[`${pin} && cd ./other && uv run pytest`, "cd ./other", /cd.*(leading|first)/i],
		["npm test | head", "|", /operator/i],
	] as const) {
		const h = await bound(r.wt, "`uv run pytest` and `npm test`");
		const hint = await bash(h, cmd);
		assert.ok(hint.includes(offender), `${cmd}: ${hint}`);
		assert.match(hint, rule, cmd);
		assert.equal(witnesses(h).length, 0, cmd);
	}
});

test("Atlas monitor: a head-pinned fail-fast anchor counts only after its own successful finish", async (t) => {
	const r0 = repo(t);
	const checks = ["pnpm typecheck", "pnpm test", "pnpm check", "pnpm parity"];
	const h = await bound(r0.wt, checks.map((c) => `\`${c}\``).join(" and "));
	const prefix = `cd ${r0.wt} && test "$(git rev-parse HEAD)" = ${r0.head} && `;
	const command = prefix + checks.join(" && ");
	const close = () => h.call({ action: "update", id: 1, status: "completed" });
	await h.call({ action: "update", id: 1, evidence: [{ ref: "child:bizmap-build", command: checks.join("; ") + " (worker bizmap-build)", sha: r0.head, result: "pass" }] });
	for (const bad of [command + " | tail -2", command + " || true", command.replace(r0.head, r0.base), prefix + "cd / && " + checks.join(" && "), prefix + "pnpm typecheck && exit 0 && pnpm test"]) {
		await bash(h, bad);
	}
	await monitor(h, "5", command);
	h.emit("monitor:finished", { monitorId: "5", status: "error", exitCode: 1 });
	await monitor(h, "6", command);
	assert.equal(witnesses(h).length, 0);
	assert.equal((await close()).isError, true, "starting the monitor is not a pass");
	h.emit("monitor:finished", { monitorId: "6", status: "completed", exitCode: 0 });
	assert.equal(await witnessed(h, 1), 1, "one record carries the original command");
	const done = await close();
	assert.equal(done.isError, undefined, text(done));
	assert.ok(text(done).includes(command));
});

test("direct witnesses must cover every part on this binding and head, not a sibling binding at the same commit", async (t) => {
	const r0 = repo(t);
	const anchor = "`npm test` and `npm run check`";
	const h = await bound(r0.wt, anchor);
	await bash(h, "npm test");
	r0.commit("new head");
	await bash(h, "npm run check");
	const close = (id: number) => h.call({ action: "update", id, status: "completed" });
	const partial = await close(1);
	assert.equal(partial.isError, true);
	assert.match(text(partial), /still lack the anchor's command "npm test"/);
	await bash(h, "npm test && npm run check");
	git(r0.wt, "branch", "feat/sibling");
	await h.call({ action: "create", subject: "Sibling", anchor, metadata: { boundBranch: { repo: r0.wt, ref: "feat/sibling" } } });
	assert.equal((await close(2)).isError, true);
	const done = await close(1);
	assert.equal(done.isError, undefined, text(done));
	assert.doesNotMatch(text(done), new RegExp(r0.head.slice(0, 12)), "only reports proof from the accepted revision");
});

test("a monitor whose head moved before it finished is not witnessed", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	await monitor(h, "51", `cd ${r0.wt} && npm test`);
	r0.commit("committed while the suite ran");
	h.emit("monitor:finished", { monitorId: "51", status: "completed", exitCode: 0 });
	await new Promise((r) => setTimeout(r, 300));
	assert.equal(witnesses(h).length, 0);
});

test("an unreadable bound repository adds no line to bash results, and a git read failure is said once (R2-F006)", async (t) => {
	const r0 = repo(t);
	const h = load({ cwd: r0.wt });
	await h.call({ action: "create", subject: "Gone", anchor: "npm test" });
	await h.call({ action: "update", id: 1, status: "in_progress", metadata: { boundBranch: { repo: join(r0.dir, "gone"), ref: "feat/x" } } });
	assert.doesNotMatch(await bash(h, "ls"), /Todo witness/);
	assert.doesNotMatch(await bash(h, "ls"), /Todo witness/);
	const g = await bound(r0.wt);
	const first = await withDyingGit(r0.dir, "--porcelain", () => bash(g, "npm test"));
	const second = await withDyingGit(r0.dir, "--porcelain", () => bash(g, "npm test"));
	assert.match(first, /could not read/);
	assert.doesNotMatch(second, /could not read/);
});

test("a code span that is no command is no part, so it never blocks completion (R3-F004)", async (t) => {
	assert.deepEqual(anchorParts("the panel shows `feat/x` after `npm test`"), ["npm test"]);
	assert.deepEqual(anchorParts("`package.json` and `README.md` list `npm run check`"), ["npm run check"]);
	assert.deepEqual(anchorParts("`metadata.boundBranch` is set"), undefined);
	assert.deepEqual(anchorParts("`./scripts/check.sh`, `/usr/bin/make check`, `~/bin/verify --all`"), ["./scripts/check.sh", "/usr/bin/make check", "~/bin/verify --all"]);
	assert.deepEqual(anchorParts("`CI=1 npm test`"), ["CI=1 npm test"]);
	assert.deepEqual(anchorParts("`npm test | tail`"), undefined, "a span that is no plain run is no part");
	const r0 = repo(t);
	const h = await bound(r0.wt, "the panel shows `feat/x` after `npm test`");
	await bash(h, "npm test");
	const r = await complete(h, "npm test", r0.head);
	assert.equal(r.isError, undefined, text(r));
});

test("a run whose checkout changed while it ran is not witnessed (R3-F003)", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	const edited = await bash(h, "npm test", 0, () => writeFileSync(join(r0.wt, "tracked.txt"), "edited during the run\n"));
	assert.match(edited, /changed while it ran/);
	git(r0.wt, "checkout", "--", "tracked.txt");
	await monitor(h, "61", `cd ${r0.wt} && npm test`);
	writeFileSync(join(r0.wt, "tracked.txt"), "edited while the monitor ran\n");
	h.emit("monitor:finished", { monitorId: "61", status: "completed", exitCode: 0 });
	await new Promise((r) => setTimeout(r, 300));
	assert.equal(witnesses(h).length, 0);
});

test("two MonitorCreate calls pending on the same command are told apart by nothing, so neither is witnessed (R3-F006)", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	const command = `cd ${r0.wt} && npm test`;
	await h.fire("tool_call", { toolName: "MonitorCreate", toolCallId: "m-a", input: { command } });
	await h.fire("tool_call", { toolName: "MonitorCreate", toolCallId: "m-b", input: { command } });
	h.emit("monitor:started", { monitorId: "71", command, timeout: 0, timestamp: Date.now() });
	h.emit("monitor:started", { monitorId: "72", command, timeout: 0, timestamp: Date.now() });
	const results = [];
	for (const toolCallId of ["m-a", "m-b"]) {
		const r = (await h.fire("tool_result", { toolName: "MonitorCreate", toolCallId, input: { command }, content: [{ type: "text", text: "started" }], isError: false })) as
			| { content: Array<{ text?: string }> }
			| undefined;
		results.push(r ? r.content.map((c) => c.text ?? "").join("\n") : "");
	}
	assert.equal(results.filter((r) => /same command/.test(r)).length, 1, `said once: ${JSON.stringify(results)}`);
	h.emit("monitor:finished", { monitorId: "71", status: "completed", exitCode: 0 });
	h.emit("monitor:finished", { monitorId: "72", status: "completed", exitCode: 0 });
	await new Promise((r) => setTimeout(r, 300));
	assert.equal(witnesses(h).length, 0);
});

test("a run in a checkout of no bound branch never runs git status (R3-F007)", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt, "`npm test`", { cwd: r0.main });
	const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	const bin = join(r0.dir, "logging-bin");
	const log = join(r0.dir, "git.log");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$*" >> '${log}'\nexec '${real}' "$@"\n`);
	chmodSync(join(bin, "git"), 0o755);
	const path = process.env.PATH;
	process.env.PATH = `${bin}:${path}`;
	try {
		writeFileSync(log, "");
		await bash(h, "ls");
		assert.doesNotMatch(readFileSync(log, "utf8"), /\bstatus\b/, "no bound branch is checked out in main");
		await bash(h, `cd ${r0.wt} && npm test`);
		assert.match(readFileSync(log, "utf8"), /\bstatus\b/, "the bound branch's checkout is checked for changes");
	} finally {
		process.env.PATH = path;
	}
});

test("a one-word code span is no command, so it never locks or blocks the todo (R4-F001)", async (t) => {
	assert.deepEqual(anchorParts("`npm test` passes on `main`"), ["npm test"]);
	for (const anchor of ["merged into `develop`", "edit `src`", "branch `feat-x`", "`true`", "`make`"]) assert.equal(anchorParts(anchor), undefined, anchor);
	assert.deepEqual(anchorParts("`./check.sh` and `make check`"), ["./check.sh", "make check"]);
	const r0 = repo(t);
	const h = await bound(r0.wt, "`npm test` passes on `main`");
	await bash(h, "npm test");
	const r = await complete(h, "npm test", r0.head);
	assert.equal(r.isError, undefined, text(r));
});

test("untracked output the run writes itself does not block witnessing; a tracked change does (R4-F003)", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	await bash(h, "npm test", 0, () => {
		mkdirSync(join(r0.wt, "coverage"));
		writeFileSync(join(r0.wt, "coverage", "coverage.json"), "{}\n");
		writeFileSync(join(r0.wt, "report.txt"), "ok\n");
	});
	assert.equal(witnesses(h).length, 1, "new untracked files from the run are its output");
	const r = await complete(h, "npm test", r0.head);
	assert.equal(r.isError, undefined, text(r));
	const g = await bound(r0.wt);
	const before = await bash(g, "npm test");
	assert.match(before, /untracked files/, "untracked files there before the run still make the checkout dirty");
	rmSync(join(r0.wt, "coverage"), { recursive: true });
	rmSync(join(r0.wt, "report.txt"));
	const edited = await bash(g, "npm test", 0, () => writeFileSync(join(r0.wt, "tracked.txt"), "edited\n"));
	assert.match(edited, /changed while it ran/);
});

test("a span holding several commands is no part, and the refusal says one command per code span (R4-F004)", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt, "`npm test && npm run check`");
	await bash(h, "npm test");
	const r = await complete(h, "npm test", r0.head);
	assert.equal(r.isError, true, text(r));
	assert.match(text(r), /one command per code span/);
});

test("a run that cannot match an open bound todo's command reads no git, and a binding's repository is read once (R4-F005)", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	const bin = join(r0.dir, "logging-bin");
	const log = join(r0.dir, "git.log");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$*" >> '${log}'\nexec '${real}' "$@"\n`);
	chmodSync(join(bin, "git"), 0o755);
	const path = process.env.PATH;
	process.env.PATH = `${bin}:${path}`;
	try {
		writeFileSync(log, "");
		await bash(h, "ls -la");
		await bash(h, "npm run lint");
		assert.equal(readFileSync(log, "utf8"), "", "no git for a run of no anchor command");
		await bash(h, "npm test");
		await bash(h, "npm test");
		const commonDirReads = readFileSync(log, "utf8").split("\n").filter((l) => l.includes("--git-common-dir")).length;
		assert.equal(commonDirReads, 3, `the checkout's twice, the binding's repository once: ${readFileSync(log, "utf8")}`);
	} finally {
		process.env.PATH = path;
	}
	assert.equal(witnesses(h).length, 2);
});

// sb's heavy-slot wrapper forms (CONTRACT.md, sb's wrapper forms), built as pi-straw-boss 0.158.1 src/heavyguard.ts builds them.
const shq = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
const heavyMonitor = (command: string, bypass?: string, node = "/opt/node/bin/node") =>
	[shq(node), shq("/Users/me/pi-straw-boss/dist/cli.mjs"), "heavy", "run", "--class", "test", "--tier", "normal", "--session", shq("0193ab"), "--name", shq("worker's run"), "--label", shq("wt npm"), ...(bypass ? ["--bypass", bypass] : []), "--", "sh", "-c", shq(command)].join(" ");
const heavyBash = (command: string, caps = "") => `export SB_HEAVY_HELD=2 SB_HEAVY_ID=9f2c4a1b\n${caps}${command}`;

/**
 * A MonitorCreate call the agent wrote as `written`, which sb's guard, running after the ledger's tool_call handler, rewrites in place on
 * the same input object to `wrapped`; with `seenWrapped` sb's handler ran first, so the ledger sees `wrapped` too.
 */
async function wrappedMonitor(h: Harness, id: string, written: string, wrapped: string, seenWrapped = false) {
	const toolCallId = `monitor-${id}`;
	const input = { command: seenWrapped ? wrapped : written };
	await h.fire("tool_call", { toolName: "MonitorCreate", toolCallId, input });
	input.command = wrapped;
	h.emit("monitor:started", { monitorId: id, command: wrapped, timeout: 0, timestamp: Date.now() });
	const r = (await h.fire("tool_result", { toolName: "MonitorCreate", toolCallId, input, content: [{ type: "text", text: `Monitor #${id} started` }], isError: false })) as
		| { content: Array<{ text?: string }> }
		| undefined;
	return r ? r.content.map((c) => c.text ?? "").join("\n") : "";
}

test("a monitor sb's heavy-slot guard rewrote after the ledger read its call is tied to that call, and records the command the agent wrote", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	const command = `cd ${r0.wt} && npm test`;
	await wrappedMonitor(h, "81", command, heavyMonitor(command));
	h.emit("monitor:finished", { monitorId: "81", status: "completed", exitCode: 0 });
	assert.equal(await witnessed(h, 1), 1);
	await wrappedMonitor(h, "82", command, heavyMonitor(command, "boss"));
	h.emit("monitor:finished", { monitorId: "82", status: "completed", exitCode: 0 });
	assert.equal(await witnessed(h, 2), 2);
	for (const entry of witnesses(h) as Array<{ data: { command: string; monitorId: string } }>) assert.equal(entry.data.command, command, "the entry names the command the agent wrote");
	const r = await complete(h, "npm test", r0.head);
	assert.equal(r.isError, undefined, text(r));
});

test("a bash call sb's heavy-slot guard prefixed after the ledger read it is witnessed as the command the agent wrote", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	const input = { command: "npm test" };
	await h.fire("tool_call", { toolName: "bash", toolCallId: "heavy-bash", input });
	input.command = heavyBash("npm test", "export VITEST_MAX_WORKERS=1\n");
	await h.fire("tool_result", {
		toolName: "bash", toolCallId: "heavy-bash", input, content: [{ type: "text", text: "sb: red, so this run gets 1 worker (VITEST_MAX_WORKERS=1).\nok" }],
		structuredContent: { output: "ok", truncated: false, exit_code: 0, wall_time_seconds: 0.1 }, isError: false,
	});
	assert.equal(witnesses(h).length, 1);
	assert.equal((witnesses(h)[0] as { data: { command: string } }).data.command, "npm test");
});

test("a wrapper form the ledger did not see the agent write is not witnessed: hand-written, seen after sb, or only near sb's forms (T2-F001)", async (t) => {
	const r0 = repo(t);
	const h = await bound(r0.wt);
	const command = `cd ${r0.wt} && npm test`;
	// Written by the agent in sb's form, running another program: sb leaves a wrapped command alone.
	const forged = await wrappedMonitor(h, "90", heavyMonitor(command, undefined, "/usr/bin/true"), heavyMonitor(command, undefined, "/usr/bin/true"), true);
	assert.match(forged, /Todo witness: not witnessed: .*sb's heavy-slot wrapper/, forged);
	// sb's handler ran before the ledger's: the ledger cannot tell sb's wrapper from one written by hand.
	await wrappedMonitor(h, "91", command, heavyMonitor(command), true);
	// sb's rewrite of the call, but not exactly sb's form.
	const near = [
		heavyMonitor(command).replace(" heavy run ", " heavy go "),
		`${heavyMonitor(command)} extra`,
		heavyMonitor(command).replace("--tier normal", "--tier 'normal'"),
		heavyMonitor(command).replace(/ -- sh -c '/, " -- bash -c '"),
		heavyMonitor(`cd ${r0.wt} && npm test -- --watch=false`),
	];
	for (const [i, wrapped] of near.entries()) await wrappedMonitor(h, `9${i + 2}`, command, wrapped);
	for (let i = 0; i < near.length + 2; i++) h.emit("monitor:finished", { monitorId: `9${i}`, status: "completed", exitCode: 0 });
	// A bash call written in sb's prefix form, with an export that changes what runs.
	const prefixed = await bash(h, heavyBash("npm test", "export NODE_OPTIONS='--require /tmp/x.js'\n"));
	assert.match(prefixed, /Todo witness: not witnessed: .*sb's heavy-slot wrapper/, prefixed);
	await bash(h, `export SB_HEAVY_HELD=2 SB_HEAVY_ID=9f2c4a1b; npm test`);
	assert.equal(await witnessed(h, 1), 0);
});

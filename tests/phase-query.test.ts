import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { load, snapshots, text, type Harness } from "./harness.ts";

// The `todo:phase` query (CONTRACT.md, Event `todo:phase`): a close guard asks the ledger whether each todo would complete now, instead
// of deriving it from the snapshot. `completable` is the completion gate's own answer, so each case below checks it against the real
// `update { status: "completed" }` on the same state.

const agentDir = realpathSync(mkdtempSync(join(tmpdir(), "ledger-phase-query-agent-")));
process.env.PI_CODING_AGENT_DIR = agentDir;
const ENV = ["PI_SUBAGENT_PARENT_ITEM", "PI_SUBAGENT_PARENT_SESSION", "PI_SUBAGENT_SESSION", "PI_SUBAGENT_ID"] as const;
for (const name of ENV) delete process.env[name];

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
	}).trim();

/** A repository on `main` (package.json with `test` and `check`) and a linked worktree on `feat/x` one commit ahead. */
function repo(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "ledger-phase-query-")));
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

type Report = {
	rendered?: string;
	phase: string;
	bound: boolean;
	head?: string;
	completable: boolean;
	missing: { commands: string[]; red: string[]; verdicts: Array<{ index: number; kind: string; text: string }>; runner?: string };
	reason?: string;
};

const tasks = (h: Harness) => snapshots(h.branch).at(-1)?.tasks ?? [];
const uidOf = (h: Harness, id = 1) => tasks(h).find((t) => t.id === id)!.uid as string;

/** Ask the ledger through `todo:phase`, as a close guard would. */
async function ask(h: Harness, items: string[], extra: Record<string, unknown> = {}): Promise<Record<string, Report>> {
	const req: Record<string, unknown> = { v: 1, session: h.sessionId, items, ...extra };
	h.emit("todo:phase", req);
	assert.ok(req.out instanceof Promise, "the ledger sets out to a promise, synchronously");
	return ((await req.out) as { items: Record<string, Report> }).items;
}

/** The report for todo `id`, read fresh, then the real completion on the same state: `completable` must equal its acceptance. */
async function agrees(h: Harness, id = 1): Promise<Report> {
	const uid = uidOf(h, id);
	const report = (await ask(h, [uid], { fresh: true }))[uid];
	assert.ok(report, "the todo is in the reply");
	const done = await h.call({ action: "update", id, status: "completed" });
	const accepted = done.isError !== true && (done.details as { error?: string } | undefined)?.error === undefined;
	assert.equal(report.completable, accepted, `completable ${report.completable}, but the update said: ${text(done)}`);
	if (report.completable) {
		assert.equal(report.reason, undefined);
		assert.deepEqual(report.missing, { commands: [], red: [], verdicts: [] }, "nothing is missing from a todo that completes");
	}
	else assert.ok(report.reason && text(done).includes(report.reason), `reason is the gate's refusal: ${report.reason} / ${text(done)}`);
	return report;
}

/** A pi journal on disk, so the launch records and a child's file can be read. */
function journal(id = randomUUID()) {
	const manager = SessionManager.create(process.cwd(), join(agentDir, "journals"), { id });
	manager.appendMessage({ role: "user", content: "start", timestamp: Date.now() });
	return manager;
}

/** A session in the main checkout with one todo of `fields`, launched into the worktree (which binds it with a start). */
async function launched(r: ReturnType<typeof repo>, fields: Record<string, unknown>, childFile?: string) {
	const manager = journal();
	const h = load({ cwd: r.main, manager });
	await h.fire("session_start", {});
	await h.call({ action: "create", subject: "Port the parser", ...fields });
	const item = uidOf(h);
	const start = git(r.wt, "rev-parse", "HEAD");
	await h.fire("tool_call", { toolName: "subagent", toolCallId: "launch", input: { item, cwd: r.wt } });
	await h.fire("tool_result", {
		toolName: "subagent", toolCallId: "launch", input: { item, cwd: r.wt },
		details: { id: "run-1", name: "worker", status: "started", item, ...(childFile ? { sessionFile: childFile } : {}) }, content: [{ type: "text", text: "started" }], isError: false,
	});
	assert.equal((tasks(h)[0].metadata as { boundBranch: { start: string } }).boundBranch.start, start);
	return { h, manager, item };
}

let calls = 0;
/** Pi's bash tool running `command` and ending with `exit`. */
async function bash(h: Harness, command: string, exit = 0) {
	const toolCallId = `bash-${++calls}`;
	await h.fire("tool_call", { toolName: "bash", toolCallId, input: { command } });
	await h.fire("tool_result", {
		toolName: "bash", toolCallId, input: { command },
		content: [{ type: "text", text: exit ? `Command exited with code ${exit}` : "ok" }],
		structuredContent: { output: "", truncated: false, exit_code: exit, wall_time_seconds: 0.1 }, isError: exit !== 0,
	});
}

const RUNNER = { runner: "sb", result: "metadata.sb.result" };
const outcome = (value: string, head?: string) => ({ sb: { result: { outcome: value, ...(head ? { head } : {}), at: "2026-12-11T00:00:00.000Z" } } });

test("a todo without a check: none, completable as the gate says (unbound yes; bound with commits of its own no)", async (t) => {
	const plain = load();
	await plain.fire("session_start", {});
	await plain.call({ action: "create", subject: "Plain" });
	const free = await agrees(plain);
	assert.deepEqual(free, { phase: "none", bound: false, completable: true, missing: { commands: [], red: [], verdicts: [] } });
	assert.equal((await agrees(plain)).completable, true, "completed: the update is a no-op the ledger accepts");
	await plain.call({ action: "delete", id: 1 });
	assert.match((await agrees(plain)).reason!, /illegal transition deleted → completed/, "deleted: reported, never completable");

	const r = repo(t);
	const { h } = await launched(r, {});
	const head = r.commit("work");
	const bound = await agrees(h);
	assert.equal(bound.phase, "none");
	assert.equal(bound.bound, true);
	assert.equal(bound.head, head);
	assert.equal(bound.completable, false);
	assert.match(bound.reason!, /has no check, and its bound branch feat\/x .* gained commits since its start/);
});

test("commands: missing until witnessed green on the head, then completable", async (t) => {
	const r = repo(t);
	const { h } = await launched(r, { check: { commands: ["npm test", "npm run check"] } });
	const head = r.commit("work");
	await bash(h, `cd ${r.wt} && npm test`);
	const half = (await ask(h, [uidOf(h)], { fresh: true }))[uidOf(h)];
	assert.equal(half.phase, "armed");
	assert.equal(half.head, head);
	assert.deepEqual(half.missing.commands, ["npm run check"]);
	assert.equal(half.completable, false);
	await bash(h, `cd ${r.wt} && npm run check`);
	const green = await agrees(h);
	assert.deepEqual({ phase: green.phase, completable: green.completable, missing: green.missing }, { phase: "shown", completable: true, missing: { commands: [], red: [], verdicts: [] } });
	assert.equal((await agrees(h)).completable, true, "completed: the no-op update is accepted, nothing missing");
});

test("an unbound todo with a check completes as before: completable, nothing missing", async () => {
	const h = load();
	await h.fire("session_start", {});
	await h.call({ action: "create", subject: "Own work", check: { commands: ["npm test"], verdicts: [{ kind: "review", text: "r" }], new: [0] } });
	const report = await agrees(h);
	assert.equal(report.bound, false);
	assert.equal(report.completable, true);
});

test("commands missing: not completable, with the gate's refusal as the reason", async (t) => {
	const r = repo(t);
	const { h } = await launched(r, { check: { commands: ["npm test"] } });
	r.commit("work");
	const report = await agrees(h);
	assert.deepEqual(report.missing.commands, ["npm test"]);
	assert.equal(report.completable, false);
});

test("a verdict open blocks completion and is listed; once recorded the todo completes", async (t) => {
	const r = repo(t);
	const { h } = await launched(r, { check: { commands: ["npm test"], verdicts: [{ kind: "review", text: "fresh reviewer" }] } });
	const head = r.commit("work");
	await bash(h, `cd ${r.wt} && npm test`);
	const open = (await ask(h, [uidOf(h)], { fresh: true }))[uidOf(h)];
	assert.equal(open.completable, false);
	assert.deepEqual(open.missing, { commands: [], red: [], verdicts: [{ index: 0, kind: "review", text: "fresh reviewer" }] });
	await h.call({ action: "update", id: 1, verdict: { index: 0, who: "reviewer", result: "fail", head } });
	assert.deepEqual((await ask(h, [uidOf(h)], { fresh: true }))[uidOf(h)].missing.verdicts, [{ index: 0, kind: "review", text: "fresh reviewer" }], "a failing record still blocks");
	assert.equal((await agrees(h)).completable, false);
	await h.call({ action: "update", id: 1, verdict: { index: 0, who: "reviewer", result: "pass", head } });
	const recorded = await agrees(h);
	assert.equal(recorded.completable, true);
	assert.deepEqual(recorded.missing.verdicts, []);
});

test("a new command without its red run is missing in red; with it the todo completes", async (t) => {
	const r = repo(t);
	const { h } = await launched(r, { check: { commands: ["npm test"], new: [0] } });
	r.commit("fix with test");
	await bash(h, `cd ${r.wt} && npm test`);
	const report = await agrees(h);
	assert.equal(report.phase, "locked");
	assert.deepEqual(report.missing.red, ["npm test"]);
	assert.deepEqual(report.missing.commands, []);
	assert.equal(report.completable, false);

	const { h: h2 } = await launched(r, { check: { commands: ["npm test"], new: [0] } });
	r.commit("red test");
	await bash(h2, `cd ${r.wt} && npm test`, 1);
	r.commit("fix");
	await bash(h2, `cd ${r.wt} && npm test`);
	const done = await agrees(h2);
	assert.equal(done.completable, true);
	assert.deepEqual(done.missing.red, []);
});

test("missing commands and red are the stored strings, byte for byte", async (t) => {
	const r = repo(t);
	const { h } = await launched(r, { check: { commands: ["npm test -- --test-name-pattern='phase query'", "npm run check"], new: [1] } });
	r.commit("work");
	const report = (await ask(h, [uidOf(h)], { fresh: true }))[uidOf(h)];
	const check = tasks(h)[0].check as { commands: string[]; new: number[] };
	assert.equal(report.missing.commands.length, 2);
	assert.deepEqual(report.missing.commands.map((c) => Buffer.from(c)), check.commands.map((c) => Buffer.from(c)));
	assert.deepEqual(report.missing.red.map((c) => Buffer.from(c)), check.new.map((i) => Buffer.from(check.commands[i])));
});

test("a runner check: passed on the head completes; no outcome names the runner; void needs the completing update to declare it", async (t) => {
	const r = repo(t);
	const { h } = await launched(r, { check: RUNNER });
	const head = r.commit("work");
	const waiting = (await ask(h, [uidOf(h)], { fresh: true }))[uidOf(h)];
	assert.equal(waiting.missing.runner, "sb");
	assert.equal(waiting.completable, false);
	await h.call({ action: "update", id: 1, metadata: outcome("passed", head) });
	const passed = await agrees(h);
	assert.equal(passed.completable, true);
	assert.equal(passed.missing.runner, undefined);

	const { h: v } = await launched(r, { check: RUNNER });
	await v.call({ action: "update", id: 1, metadata: outcome("void") });
	const voided = await agrees(v);
	assert.equal(voided.completable, false, "a status-only update does not declare the void outcome");
	assert.match(voided.reason!, /declare the void outcome in the completing update/);
	assert.deepEqual(voided.missing, { commands: [], red: [], verdicts: [] }, "no run or verdict is what it lacks");
});

test("a merged branch whose own work was witnessed completes although its head was not", async (t) => {
	const r = repo(t);
	const { h } = await launched(r, { check: { commands: ["npm test"] } });
	const work = r.commit("work");
	await bash(h, `cd ${r.wt} && npm test`);
	await h.call({ action: "update", id: 1, evidence: [{ command: "npm test", sha: work, result: "pass" }] });
	r.commit("untested tail");
	git(r.main, "merge", "-q", "--ff-only", "feat/x");
	const report = await agrees(h);
	assert.equal(report.completable, true, report.reason ?? "");
	assert.equal(report.phase, "armed", "the head itself was never witnessed");
});

test("a child's witnessed run of the parent's check makes the parent completable (decision 7)", async (t) => {
	const r = repo(t);
	const childManager = journal();
	const childFile = childManager.getSessionFile()!;
	const { h, manager, item } = await launched(r, { check: { commands: ["npm test"] } }, childFile);
	const vars = { PI_SUBAGENT_PARENT_ITEM: item, PI_SUBAGENT_PARENT_SESSION: manager.getSessionFile()!, PI_SUBAGENT_SESSION: childFile, PI_SUBAGENT_ID: "run-1" };
	for (const [name, value] of Object.entries(vars)) process.env[name] = value;
	let child: Harness;
	try {
		child = load({ cwd: r.wt, manager: childManager });
		await child.fire("session_start", {});
	} finally {
		for (const name of ENV) delete process.env[name];
	}
	r.commit("work");
	await bash(child, "npm test");
	const fresh = (await ask(h, [item], { fresh: true, renderCwd: r.wt }))[item];
	assert.match(fresh.rendered ?? "", /npm test  \[green on head\]/);
	const report = await agrees(h);
	assert.equal(report.completable, true);
	assert.equal(report.phase, "shown");
});

test("only a fresh query in the matching clean checkout gets the current instruction block", async (t) => {
	const r = repo(t);
	const { h, item } = await launched(r, { check: { commands: ["npm test", "npm run check"], new: [0] } });
	r.commit("test");
	await bash(h, `cd ${r.wt} && npm test`, 1);
	const head = r.commit("fix");
	await bash(h, `cd ${r.wt} && npm test`);
	const query = async (renderCwd: unknown, fresh = true) => (await ask(h, [item], { fresh, renderCwd }))[item];
	const current = await query(r.wt);
	assert.equal(current.head, head);
	assert.match(current.rendered ?? "", /npm test  \[new: red seen; green on head\]\n +npm run check\n/);
	assert.ok(text(await h.call({ action: "get", id: 1 })).includes(current.rendered!));
	assert.deepEqual(current.missing.commands, ["npm run check"]);
	assert.equal((await query(r.wt, false)).rendered, undefined);
	for (const cwd of [undefined, null, {}, "wt", r.main, r.dir, `${r.wt}\0x`, join(r.wt, "gone")]) {
		const result = await query(cwd);
		assert.equal(result.rendered, undefined);
		assert.equal(result.phase, current.phase);
	}
	const dirt = join(r.wt, "untracked");
	writeFileSync(dirt, "x");
	assert.equal((await query(r.wt)).rendered, undefined);
	rmSync(dirt);
	git(r.wt, "checkout", "-q", "-b", "sibling");
	assert.equal((await query(r.wt)).rendered, undefined, "same sha, wrong branch");
	git(r.wt, "checkout", "-q", "feat/x");
	r.commit("another change");
	const moved = await query(r.wt);
	assert.ok(moved.rendered);
	assert.doesNotMatch(moved.rendered, /green on head/);
	await bash(h, `cd ${r.wt} && npm test && npm run check`);
	assert.match((await query(r.wt)).rendered ?? "", /shown/);
	assert.equal((await agrees(h)).completable, true);
	assert.equal((await query(r.wt)).rendered, undefined, "closed");
});

test("a runner, verdict-only or unbound task never has dispatch instructions from phase", async (t) => {
	const r = repo(t);
	for (const check of [RUNNER, { verdicts: [{ kind: "other", text: "ready" }] }]) {
		const { h, item } = await launched(r, { check });
		assert.equal((await ask(h, [item], { fresh: true, renderCwd: r.wt }))[item].rendered, undefined);
	}
	const h = load();
	await h.fire("session_start", {});
	await h.call({ action: "create", subject: "Own work", check: { commands: ["npm test"] } });
	assert.equal((await ask(h, [uidOf(h)], { fresh: true, renderCwd: r.wt }))[uidOf(h)].rendered, undefined);
});

test("malformed requests and other versions get no out; a set out is left alone; unknown uids are omitted", async () => {
	const h = load();
	await h.fire("session_start", {});
	await h.call({ action: "create", subject: "Plain" });
	for (const req of [
		{ v: 2, session: h.sessionId, items: [uidOf(h)] },
		{ v: 1, items: [uidOf(h)] },
		{ v: 1, session: h.sessionId },
		{ v: 1, session: h.sessionId, items: [1] },
		{ v: 1, session: h.sessionId, items: "t_aaaaaaaaaa" },
	] as Array<Record<string, unknown>>) {
		h.emit("todo:phase", req);
		assert.equal(req.out, undefined, JSON.stringify(req));
	}
	h.emit("todo:phase", null);
	const taken = { v: 1, session: h.sessionId, items: [uidOf(h)], out: "mine" };
	h.emit("todo:phase", taken);
	assert.equal(taken.out, "mine");
	const items = await ask(h, ["t_zzzzzzzzzz", uidOf(h)]);
	assert.deepEqual(Object.keys(items), [uidOf(h)]);
	assert.deepEqual(await ask(h, [uidOf(h)], { session: "no-such-session" }), {});
});

test("one git batch serves a repository's phases per boundary, not the next boundary", async (t) => {
	const r = repo(t);
	const repoDir = git(r.wt, "rev-parse", "--path-format=absolute", "--git-common-dir");
	const bound = ["main", "feat/x", "feat/x"].map((ref, i) => ({
		id: i + 1, uid: `t_${"abc"[i].repeat(10)}`, status: "in_progress", subject: ref,
		metadata: { boundBranch: { repo: repoDir, ref, start: r.start } }, check: { verdicts: [{ kind: "review", text: "ready" }] },
	}));
	const h = load({ cwd: r.main, branch: [{ type: "custom", customType: "todo/v1", data: { v: 1, tasks: bound, nextId: 4 } }] });
	const trace = join(r.dir, "phases.trace"), prior = process.env.GIT_TRACE2_EVENT;
	process.env.GIT_TRACE2_EVENT = trace;
	t.after(() => { if (prior === undefined) delete process.env.GIT_TRACE2_EVENT; else process.env.GIT_TRACE2_EVENT = prior; });
	const starts = () => readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(e => e.event === "start" && e.argv.includes(repoDir)).length;
	await h.fire("session_start");
	const restore = starts(), ids = bound.map(t => t.uid);
	const query = async () => {
		const before = starts();
		const result = await ask(h, ids, { fresh: true });
		return { heads: ids.map(id => result[id].head), starts: starts() - before };
	};
	const main = git(r.main, "rev-parse", "main");
	const first = await query();
	git(r.main, "pack-refs", "--all");
	const second = await query();
	const moved = r.commit("new work");
	const third = await query();
	assert.deepEqual(first.heads, [main, r.start, r.start]);
	assert.deepEqual(second.heads, first.heads);
	assert.deepEqual(third.heads, [main, moved, moved]);
	git(r.wt, "switch", "--quiet", "--detach");
	git(r.main, "branch", "-D", "feat/x");
	assert.deepEqual((await query()).heads, [main, undefined, undefined], "an absent ref cannot shift the answers");
	assert.deepEqual([restore, first.starts, second.starts, third.starts], [1, 1, 1, 1]);
});

test("a witnessed phase cannot supply an old head to completion after another commit", async (t) => {
	const r = repo(t);
	const { h, item } = await launched(r, { check: { commands: ["npm test"] } });
	r.commit("work");
	await bash(h, `cd ${r.wt} && npm test`);
	assert.equal((await ask(h, [item], { fresh: true }))[item].completable, true);
	r.commit("more");
	const done = await h.call({ action: "update", id: 1, status: "completed" });
	assert.equal(done.isError, true, text(done));
	assert.match(text(done), /npm test/);
});

test("git reads are cached for 60 s like get's branch line; fresh reads again; a git failure gives a reason, never a rejection", async (t) => {
	const r = repo(t);
	const { h } = await launched(r, { check: { commands: ["npm test"] } });
	const first = r.commit("work");
	const uid = uidOf(h);
	const at = Date.now();
	t.mock.method(Date, "now", () => at);
	assert.equal((await ask(h, [uid]))[uid].head, first);
	const second = r.commit("more");
	assert.equal((await ask(h, [uid]))[uid].head, first, "a cached read serves the next query");
	assert.equal((await ask(h, [uid], { fresh: true }))[uid].head, second);
	assert.equal((await ask(h, [uid]))[uid].head, second, "fresh replaces an older answer even in the same clock tick");

	const path = process.env.PATH;
	process.env.PATH = "/nonexistent";
	let report: Report;
	try {
		report = (await ask(h, [uid], { fresh: true }))[uid];
	} finally {
		process.env.PATH = path;
	}
	assert.equal(report.completable, false);
	assert.match(report.reason!, /git could not run/);
});

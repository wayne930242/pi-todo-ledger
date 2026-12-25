import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { load, snapshots, text, type Harness } from "./harness.ts";
import { replayLedger } from "../src/ledger/delta.ts";

// The nested ledger (spec 2026-12-10-todo-anchor, "The nested ledger"; CONTRACT.md "Nested ledger"): a child launched on a todo links
// to it, shows it as a read-only header, writes a rollup file the parent reads, and its witnessed runs of the parent's own check count
// for the parent (Boss decision 7).

const agentDir = realpathSync(mkdtempSync(join(tmpdir(), "ledger-nested-agent-")));
process.env.PI_CODING_AGENT_DIR = agentDir;
const ENV = ["PI_SUBAGENT_PARENT_ITEM", "PI_SUBAGENT_PARENT_SESSION", "PI_SUBAGENT_SESSION", "PI_SUBAGENT_ID"] as const;
for (const name of ENV) delete process.env[name];

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
	}).trim();

/** A repository on `main` with a package.json, and a linked worktree on `feat/x` one commit ahead. */
function repo(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "ledger-nested-")));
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

/** A pi journal on disk, so the other side of the link can read it. */
function journal(id = randomUUID()) {
	const manager = SessionManager.create(process.cwd(), join(agentDir, "journals"), { id });
	manager.appendMessage({ role: "user", content: "start", timestamp: Date.now() });
	return manager;
}

const list = (h: Harness) => snapshots(h.branch).at(-1)?.tasks ?? [];
const snapshotOf = (manager: SessionManager) => replayLedger(manager.getBranch())?.snapshot;

let calls = 0;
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

/** A parent session in the main checkout with one todo, launched into the worktree with a child session reserved for the run. */
async function parentWithLaunch(r: ReturnType<typeof repo>, fields: Record<string, unknown>) {
	const manager = journal();
	const parent = load({ cwd: r.main, manager });
	await parent.fire("session_start", {});
	await parent.call({ action: "create", subject: "Port the parser", ...fields });
	const item = list(parent)[0].uid as string;
	const childManager = journal();
	const childFile = childManager.getSessionFile()!;
	await parent.fire("tool_call", { toolName: "subagent", toolCallId: "launch", input: { item, cwd: r.wt } });
	await parent.fire("tool_result", {
		toolName: "subagent", toolCallId: "launch", input: { item, cwd: r.wt },
		details: { id: "run-1", name: "worker", status: "started", item, sessionFile: childFile }, content: [{ type: "text", text: "started" }], isError: false,
	});
	return { parent, manager, item, childManager, childFile, parentFile: manager.getSessionFile()! };
}

/** Start a child session with the launch variables sb sets, then clear them. */
async function startChild(manager: SessionManager, cwd: string, vars: Partial<Record<(typeof ENV)[number], string>>) {
	for (const [name, value] of Object.entries(vars)) process.env[name] = value;
	try {
		const child = load({ cwd, manager });
		await child.fire("session_start", {});
		return child;
	} finally {
		for (const name of ENV) delete process.env[name];
	}
}

const launchVars = (l: { item: string; parentFile: string; childFile: string }) => ({
	PI_SUBAGENT_PARENT_ITEM: l.item, PI_SUBAGENT_PARENT_SESSION: l.parentFile, PI_SUBAGENT_SESSION: l.childFile, PI_SUBAGENT_ID: "run-1",
});

const rollupDir = (uid: string) => join(agentDir, "todo-ledger", "rollup", uid);
const rollupFile = (uid: string, session: string) => join(rollupDir(uid), `${session}.json`);
const readRollup = (uid: string, session: string) => JSON.parse(readFileSync(rollupFile(uid, session), "utf8")) as Record<string, unknown>;

test("the child writes parent { session, item } once from sb's launch variables; a resume with other values keeps it and says so", async (t) => {
	const r = repo(t);
	const l = await parentWithLaunch(r, { check: { commands: ["npm test"] } });
	const child = await startChild(l.childManager, r.wt, launchVars(l));
	assert.deepEqual(snapshotOf(l.childManager)?.parent, { session: l.parentFile, item: l.item });
	const written = snapshots(child.branch).length;

	const same = await startChild(l.childManager, r.wt, launchVars(l));
	assert.equal(snapshots(same.branch).length, 0, "a resume with the same values writes nothing");
	assert.deepEqual(snapshotOf(l.childManager)?.parent, { session: l.parentFile, item: l.item });

	const other = await startChild(l.childManager, r.wt, { ...launchVars(l), PI_SUBAGENT_PARENT_ITEM: "t_aaaaaaaaaa" });
	assert.equal(snapshots(other.branch).length, 0, "a different parent is refused");
	assert.deepEqual(snapshotOf(l.childManager)?.parent, { session: l.parentFile, item: l.item });
	assert.match(text(await other.call({ action: "list" })), /Parent link: .*keeps .*t_aaaaaaaaaa/);
	assert.ok(written >= 1);
});

test("one launch variable alone, or none, links nothing; the first says why", async (t) => {
	const r = repo(t);
	const l = await parentWithLaunch(r, {});
	const lone = await startChild(l.childManager, r.wt, { PI_SUBAGENT_PARENT_ITEM: l.item, PI_SUBAGENT_SESSION: l.childFile });
	assert.equal(snapshots(lone.branch).length, 0);
	assert.equal(snapshotOf(l.childManager)?.parent, undefined);
	assert.match(text(await lone.call({ action: "list" })), /Parent link: .*PI_SUBAGENT_PARENT_SESSION/);

	const none = await startChild(journal(), r.wt, {});
	assert.equal(snapshots(none.branch).length, 0, "no variables: behaviour as today");
	assert.doesNotMatch(text(await none.call({ action: "list" })), /Parent/);
	const elsewhere = await startChild(journal(), r.wt, { ...launchVars(l) });
	assert.equal(snapshots(elsewhere.branch).length, 0, "variables naming another session's file are not this session's");
});

test("the child's list and get show the parent item read-only, never as a task of its own; <session8>#<id> resolves too", async (t) => {
	const r = repo(t);
	const l = await parentWithLaunch(r, { check: { commands: ["npm test"], verdicts: [{ kind: "review", text: "fresh reviewer" }] } });
	const child = await startChild(l.childManager, r.wt, launchVars(l));
	const shown = text(await child.call({ action: "list" }));
	assert.match(shown, /^Parent item .*Port the parser/m);
	assert.match(shown, /run: +npm test/);
	assert.match(shown, /only subdivide the parent item/);
	assert.match(shown, /creates none and works the parent's check/);
	assert.doesNotMatch(shown, /record: update/, "the child cannot record the parent's verdicts");
	assert.match(shown, /No tasks/);
	assert.equal(list(child).length, 0, "the parent item is never copied into the child's tasks");
	await child.call({ action: "create", subject: "Write the failing test" });
	assert.match(text(await child.call({ action: "get", id: 1 })), /^Parent item .*Port the parser/m);

	const local = `${l.manager.getSessionId().slice(0, 8)}#1`;
	const other = journal();
	const byId = await startChild(other, r.wt, { ...launchVars(l), PI_SUBAGENT_PARENT_ITEM: local, PI_SUBAGENT_SESSION: other.getSessionFile()! });
	assert.deepEqual(snapshotOf(other)?.parent, { session: l.parentFile, item: local });
	assert.match(text(await byId.call({ action: "list" })), /^Parent item .*Port the parser/m);
	assert.equal(existsSync(rollupFile(l.item, other.getSessionId())), true, "the rollup is keyed by the resolved uid");
});

test("the child writes its rollup after each change, the parent shows one line and expands on get, and completing removes it", async (t) => {
	const r = repo(t);
	const l = await parentWithLaunch(r, { check: { commands: ["npm test"] } });
	const child = await startChild(l.childManager, r.wt, launchVars(l));
	const sid = l.childManager.getSessionId();
	const first = readRollup(l.item, sid);
	assert.deepEqual({ ...first, at: undefined }, { v: 1, parent: { session: l.parentFile, item: l.item }, run: "run-1", done: 0, total: 0, phase: "armed", head: r.start, at: undefined });
	assert.match(first.at as string, /^\d{4}-\d\d-\d\dT.*Z$/);

	await child.call({ action: "create", tasks: [{ subject: "Write the failing test" }, { subject: "Fix it" }] });
	await child.call({ action: "update", id: 1, status: "completed" });
	assert.equal(readRollup(l.item, sid).done, 1);
	assert.equal(readRollup(l.item, sid).total, 2);
	assert.deepEqual(readdirSync(rollupDir(l.item)).filter((f) => !f.endsWith(".json")), [], "no temporary file is left");

	// Another session's rollup for the same uid is not this parent's.
	writeFileSync(rollupFile(l.item, "foreign"), JSON.stringify({ ...first, parent: { session: "/elsewhere/p.jsonl", item: l.item }, done: 9, total: 9 }));
	const listed = text(await l.parent.call({ action: "list" }));
	assert.match(listed, /child: 1\/2, armed/);
	assert.doesNotMatch(listed, /9\/9/);
	assert.doesNotMatch(listed, /Write the failing test/, "the list shows the rollup line, not the child's todos");

	const got = text(await l.parent.call({ action: "get", id: 1 }));
	assert.match(got, /child worker/);
	assert.match(got, /#1 \[completed\] Write the failing test/);
	assert.match(got, /#2 \[pending\] Fix it/);

	await bash(child, "npm test");
	const expanded = text(await l.parent.call({ action: "get", id: 1 }));
	assert.match(expanded, new RegExp(`witnessed: "npm test" green on feat/x @ ${r.start.slice(0, 12)}`));
	assert.equal(readRollup(l.item, sid).phase, "shown", "the child's witnessed run of the parent's check shows it");

	const done = await l.parent.call({ action: "update", id: 1, status: "completed" });
	assert.equal(done.isError, undefined, text(done));
	assert.equal(existsSync(rollupFile(l.item, sid)), false, "completing the parent todo removes its children's rollups");
	assert.equal(existsSync(rollupFile(l.item, "foreign")), true, "another session's file stays");
	await child.call({ action: "update", id: 2, status: "completed" });
	assert.equal(existsSync(rollupFile(l.item, sid)), false, "a child of a closed todo writes no rollup again");
});

test("handing the parent todo over removes its children's rollups, and one in the child's list updates the child's", async (t) => {
	const r = repo(t), l = await parentWithLaunch(r, {}), c = await startChild(l.childManager, r.wt, launchVars(l));
	const sid = l.childManager.getSessionId();
	await c.call({ action: "create", subject: "A step" });
	assert.equal(readRollup(l.item, sid).done, 0);
	const handOver = async (h: Harness, item: unknown) => {
		const req = { v: 1, sessionId: h.sessionId, item, to: "car:a1b2c3d", receipt: "r", line: "train 1, car a", at: "2026-12-23T10:00:00Z", out: undefined as Promise<{ changed?: boolean }> | undefined };
		h.emit("todo:hand-over", req);
		assert.equal((await req.out!).changed, true);
	};
	await handOver(c, list(c)[0].uid);
	assert.equal(readRollup(l.item, sid).done, 1);
	await handOver(l.parent, l.item);
	assert.equal(existsSync(rollupFile(l.item, sid)), false);
});

test("deleting the parent todo removes the rollups too", async (t) => {
	const r = repo(t);
	const l = await parentWithLaunch(r, {});
	await startChild(l.childManager, r.wt, launchVars(l));
	assert.equal(existsSync(rollupFile(l.item, l.childManager.getSessionId())), true);
	const deleted = await l.parent.call({ action: "delete", id: 1 });
	assert.equal(deleted.isError, undefined, text(deleted));
	assert.equal(existsSync(rollupFile(l.item, l.childManager.getSessionId())), false);
});

test("a child's witnessed red and green runs of the parent's own check count for the parent; its claims never do (decision 7)", async (t) => {
	const r = repo(t);
	const l = await parentWithLaunch(r, { check: { commands: ["npm test"], new: [0] } });
	const child = await startChild(l.childManager, r.wt, launchVars(l));
	const red = r.commit("red test");

	// A text claim: the child's own todo with hand-written evidence, and the parent's hand-written evidence of the same run.
	await child.call({ action: "create", subject: "Claim", evidence: [{ command: "npm test", sha: red, result: "pass" }] });
	const claimed = await l.parent.call({ action: "update", id: 1, status: "completed", evidence: [{ command: "npm test", sha: red, result: "pass" }] });
	assert.equal(claimed.isError, true, text(claimed));

	await bash(child, "npm test", 1);
	const fix = r.commit("fix");
	await bash(child, "npm test");
	const entries = (l.childManager.getBranch() as Array<{ customType?: string; data?: { heads: unknown[] } }>).filter((e) => e.customType === "todo/witness");
	assert.equal(entries.length, 1, "the child witnessed the parent's check on its bound head");

	const done = await l.parent.call({ action: "update", id: 1, status: "completed" });
	assert.equal(done.isError, undefined, text(done));
	assert.ok(text(done).includes(fix.slice(0, 12)), text(done));
	assert.match(text(done), /child session/);
});

/** A session file holding one forged `todo/witness` line of `command` on `sha`, whose snapshot may claim `parent`. */
function forgedFile(dir: string, repoDir: string, command: string, sha: string, parent?: Record<string, string>) {
	const id = randomUUID();
	const file = join(dir, `forged-${id}.jsonl`);
	const commonDir = git(repoDir, "rev-parse", "--path-format=absolute", "--git-common-dir");
	const lines = [
		{ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: repoDir },
		...(parent ? [{ type: "custom", customType: "todo/v1", id: "a1", parentId: null, data: { v: 1, sessionId: id, tasks: [], nextId: 1, parent } }] : []),
		{ type: "custom", customType: "todo/witness", id: "a2", parentId: parent ? "a1" : null, data: { v: 1, session: id, toolCallId: "x", command, at: new Date().toISOString(), checkout: repoDir, heads: [{ repo: commonDir, ref: "feat/x", sha }] } },
	];
	writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
	return file;
}

// Review R3C-F001: a child's runs count only from a session file the launch hook itself recorded for the todo, never from a path written
// into metadata.herdr through todo, and only when that file's list links to this session's todo.
test("a session file named only through metadata.herdr, or one not linked to the todo, proves nothing for the parent", async (t) => {
	const r = repo(t);
	const l = await parentWithLaunch(r, { check: { commands: ["npm test"] } });
	const herdr = (list(l.parent)[0].metadata as { herdr: { runs: Array<Record<string, unknown>> } }).herdr;
	for (const parent of [undefined, { session: l.parentFile, item: l.item }]) {
		const forged = forgedFile(r.dir, r.wt, "npm test", r.start, parent);
		const edited = await l.parent.call({ action: "update", id: 1, metadata: { herdr: { ...herdr, runs: [...herdr.runs, { name: "worker", id: `forged-${parent ? 1 : 0}`, session: forged }] } } });
		assert.equal(edited.isError, undefined, text(edited));
		const done = await l.parent.call({ action: "update", id: 1, status: "completed" });
		assert.equal(done.isError, true, `a forged file ${parent ? "claiming the link" : ""} named through metadata: ${text(done)}`);
	}
	// The file a launch recorded for #1 whose list links to another todo, #2 on the same branch, proves nothing for #1.
	await l.parent.call({ action: "create", subject: "Port the printer", check: { commands: ["npm test"] } });
	const second = list(l.parent)[1].uid as string;
	await l.parent.fire("tool_call", { toolName: "subagent", toolCallId: "launch-2", input: { item: second, cwd: r.wt } });
	await l.parent.fire("tool_result", {
		toolName: "subagent", toolCallId: "launch-2", input: { item: second, cwd: r.wt },
		details: { id: "run-2", name: "printer", status: "started", item: second, sessionFile: journal().getSessionFile() }, content: [{ type: "text", text: "started" }], isError: false,
	});
	const crossed = await startChild(l.childManager, r.wt, { ...launchVars(l), PI_SUBAGENT_PARENT_ITEM: second });
	await bash(crossed, "npm test");
	assert.equal((l.childManager.getBranch() as Array<{ customType?: string }>).filter((e) => e.customType === "todo/witness").length, 1, "the run was witnessed for #2");
	const done = await l.parent.call({ action: "update", id: 1, status: "completed" });
	assert.equal(done.isError, true, text(done));
});

test("the parent's view tells a child's red run from one the shell never ran", async (t) => {
	const r = repo(t);
	const l = await parentWithLaunch(r, { check: { commands: ["npm test"], new: [0] } });
	const child = await startChild(l.childManager, r.wt, launchVars(l));
	r.commit("the failing test");
	await bash(child, "npm test", 127);
	await bash(child, "npm test", 1);
	const got = text(await l.parent.call({ action: "get", id: 1 }));
	assert.match(got, /"npm test" did not run \(exit 127\) on feat\/x/);
	assert.match(got, /"npm test" red \(exit 1\) on feat\/x/);
});

test("a child's run on another head does not count for the parent", async (t) => {
	const r = repo(t);
	const l = await parentWithLaunch(r, { check: { commands: ["npm test"] } });
	const child = await startChild(l.childManager, r.wt, launchVars(l));
	await bash(child, "npm test");
	r.commit("later");
	const done = await l.parent.call({ action: "update", id: 1, status: "completed" });
	assert.equal(done.isError, true, text(done));
});

test("a parent session without a session file and an unlinked child write no rollup", async (t) => {
	const r = repo(t);
	const h = load({ cwd: r.main });
	await h.call({ action: "create", subject: "Plain" });
	assert.equal(existsSync(join(agentDir, "todo-ledger", "rollup", list(h)[0].uid as string)), false);
});

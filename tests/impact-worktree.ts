import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { getState } from "../src/state/store.ts";
import { load, text } from "./harness.ts";

const env = ["PI_SUBAGENT_PARENT_ITEM", "PI_SUBAGENT_PARENT_SESSION", "PI_SUBAGENT_SESSION", "PI_SUBAGENT_ID"];
for (const key of env) delete process.env[key];

export async function project(t: TestContext, commands = ["npm test"], files: Record<string, string> = {}, check = {}) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "ledger-project-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	process.env.PI_CODING_AGENT_DIR = dir;
	const main = join(dir, "main"), wt = join(dir, "wt");
	const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" }).trim();
	git("init", "-q", "-b", "main", main);
	const write = (name: string, content: string, root = wt) => {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		writeFileSync(join(root, name), content);
	};
	for (const [name, data] of Object.entries({ "package.json": JSON.stringify({ type: "module", scripts: { test: "node --test", check: "tsc" } }), ...files })) write(name, data, main);
	const commit = (root = wt) => {
		git("-C", root, "add", ".");
		git("-C", root, "commit", "-q", "--allow-empty", "-m", "work");
		return git("-C", root, "rev-parse", "HEAD");
	};
	const start = commit(main);
	git("-C", main, "worktree", "add", "-q", "-b", "feat/x", wt);
	const journal = () => {
		const manager = SessionManager.create(dir, join(dir, "journals"));
		manager.appendMessage({ role: "user", content: "start", timestamp: Date.now() });
		return manager;
	};
	const manager = journal(), other = journal();
	const parent = load({ cwd: main, manager });
	await parent.fire("session_start", {});
	const created = await parent.call({ action: "create", subject: "check", check: { commands, ...check } });
	assert.ok(!created.isError, text(created));
	const item = getState(parent.sessionId).tasks[0].uid!;
	const childFile = other.getSessionFile()!, parentFile = manager.getSessionFile()!;
	const launch = { toolName: "subagent", toolCallId: "launch", input: { item, cwd: wt } };
	await parent.fire("tool_call", launch);
	await parent.fire("tool_result", { ...launch, details: { id: "run", name: "worker", status: "started", item, sessionFile: childFile }, content: [], isError: false });
	const child = load({ cwd: wt, manager: other });
	Object.assign(process.env, { PI_SUBAGENT_PARENT_ITEM: item, PI_SUBAGENT_PARENT_SESSION: parentFile, PI_SUBAGENT_SESSION: childFile, PI_SUBAGENT_ID: "run" });
	try { await child.fire("session_start", {}); } finally { for (const key of env) delete process.env[key]; }
	return { parent, child, item, parentFile, childFile, wt, main, write, start, commit, git: (...args: string[]) => git("-C", wt, ...args) };
}

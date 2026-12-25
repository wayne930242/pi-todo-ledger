import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { missingCommands } from "../src/ledger/check-repo.ts";
import { load, snapshots, text } from "./harness.ts";

/** A directory with a `.git` directory, a package.json, a Makefile and a script: enough for the file reads, no git process. */
function checkout(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "ledger-check-repo-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, ".git"));
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { check: "tsc", test: "node --test", "gui:build": "vite build" } }));
	writeFileSync(join(dir, "Makefile"), ".PHONY: lint\nlint:\n\techo lint\nbuild test-all: deps\n\techo\nVAR := x\n");
	mkdirSync(join(dir, "scripts"));
	writeFileSync(join(dir, "scripts", "check.sh"), "#!/bin/sh\n");
	mkdirSync(join(dir, "packages", "app"), { recursive: true });
	return dir;
}

test("commands are looked up in the repository by file reads only, with the closest match", (t) => {
	const dir = checkout(t);
	const found = (commands: string[], at = dir) => missingCommands(commands, at).map((m) => [m.command, m.closest]);
	assert.deepEqual(found(["npm run check", "npm test -- parser", "npm run gui:build", "make lint", "make build", "make VAR=1 test-all", "./scripts/check.sh", "cd scripts && ./check.sh"]), []);
	assert.deepEqual(found(["npm run typecheck"]), [["npm run typecheck", "npm run check"]]);
	assert.deepEqual(found(["pnpm typecheck"]), [["pnpm typecheck", "pnpm check"]]);
	assert.deepEqual(found(["pnpm run tests"]), [["pnpm run tests", "pnpm run test"]]);
	assert.deepEqual(found(["make lnt"]), [["make lnt", "make lint"]]);
	assert.deepEqual(found(["./scripts/chek.sh"]), [["./scripts/chek.sh", "./scripts/check.sh"]]);
	assert.deepEqual(found(["npm run check"], join(dir, "packages", "app")), [], "the nearest package.json up to the root");
	// Not looked up: PATH commands, options before the subcommand, paths outside the repository, npm's own commands.
	assert.deepEqual(found(["go test ./...", "node --test x.ts", "npm --prefix x test", "make -C sub lint", "/bin/check x", "~/bin/check x", "cd /elsewhere && npm run nope", "npm ci", "pnpm install", "./../outside.sh"]), []);
	const bare = realpathSync(mkdtempSync(join(tmpdir(), "ledger-check-norepo-")));
	t.after(() => rmSync(bare, { recursive: true, force: true }));
	assert.deepEqual(missingCommands(["npm run typecheck", "./nope.sh"], bare), [], "outside any repository nothing is read");
});

test("an unbound todo with a missing command is set with a warning naming the closest match", async (t) => {
	const dir = checkout(t);
	const h = load({ cwd: dir });
	const r = await h.call({ action: "create", subject: "Check it", check: { commands: ["npm run typecheck"] } });
	assert.equal(r.isError, undefined, text(r));
	assert.match(text(r), /Todo check: #1 names commands the repository does not have: "npm run typecheck" \(.*package\.json has no script "typecheck"; closest: `npm run check`\)/);
	assert.equal(snapshots(h.branch).length, 1, "the warning does not refuse");
	const fine = await h.call({ action: "update", id: 1, check: { commands: ["npm run check"] } });
	assert.doesNotMatch(text(fine), /Todo check: #1 names/);
});

test("a bound todo whose check names a missing command is refused, naming the closest match", async (t) => {
	const dir = checkout(t);
	const h = load({ cwd: "/somewhere/else" });
	const boundBranch = { repo: join(dir, ".git"), ref: "feat/x", worktree: dir };
	const r = await h.call({ action: "create", subject: "Check it", metadata: { boundBranch }, check: { commands: ["npm run typecheck", "npm test"] } });
	assert.equal(r.isError, true, text(r));
	assert.match(text(r), /#1 is bound to branch feat\/x: its check names commands its repository does not have: "npm run typecheck" .*closest: `npm run check`/);
	assert.doesNotMatch(text(r), /"npm test"/, "only the missing command is named");
	assert.equal(snapshots(h.branch).length, 0);
	await h.call({ action: "create", subject: "Plain", metadata: { boundBranch } });
	const update = await h.call({ action: "update", id: 1, check: { commands: ["make lnt"] } });
	assert.equal(update.isError, true, text(update));
	assert.match(text(update), /closest: `make lint`/);
});

test("setting a check, and get, carry the rendered instruction block", async (t) => {
	const dir = checkout(t);
	const h = load({ cwd: dir });
	const check = { setup: ["npm ci"], commands: ["npm test -- parser", "npm run check"], verdicts: [{ kind: "review", text: "fresh reviewer, P0/P1 = 0" }], new: [0] };
	const created = await h.call({ action: "create", subject: "Port the parser", check });
	const block = [
		"Check #1 (draft, not bound)",
		"  setup:  npm ci",
		"  run:    npm test -- parser  [new: run it failing first]",
		"          npm run check",
		"  how:    commit first; run each line alone with bash or MonitorCreate in",
		`          ${dir} on a clean head;`,
		"          one leading `cd <dir> &&` and trailing redirections are allowed;",
		"          pipes, chains, other prefixes and expansions do not count.",
		"          Runs are witnessed only while the todo is bound to a branch.",
		"  new:    run each [new] line once failing on a commit after the binding's start (the red-test commit), before the fix.",
		"          if the fix is in: commit a revert of it that keeps the test, run the line there, revert that commit.",
		"  verdicts: 0 review (fresh reviewer, P0/P1 = 0): not recorded",
		"  record: update { id: 1, verdict: { index, who, result } }",
	].join("\n");
	assert.ok(text(created).includes(block), text(created));
	assert.ok(text(await h.call({ action: "get", id: 1 })).includes(block));
	const status = await h.call({ action: "update", id: 1, status: "in_progress" });
	assert.doesNotMatch(text(status), /Check #1/, "a call that sets no check carries no block");
	assert.match(text(await h.call({ action: "get", id: 1 })), /^Check #1 \(locked, not bound\)$/m, "in progress locks it; the new command was not seen failing");
});

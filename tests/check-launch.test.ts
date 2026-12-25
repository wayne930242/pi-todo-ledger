import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { load, snapshots, text, type Harness } from "./harness.ts";

/**
 * A checkout for the file reads: a package.json and a `.git`, a directory for a main checkout or a file (`gitdir: …`) for a linked
 * worktree, which a launch binds to its branch. No git process runs.
 */
function checkout(t: TestContext, linked: boolean) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "ledger-check-launch-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	if (linked) writeFileSync(join(dir, ".git"), "gitdir: /elsewhere/.git/worktrees/x\n");
	else mkdirSync(join(dir, ".git"));
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { check: "tsc", test: "node --test" } }));
	mkdirSync(join(dir, "src"));
	return dir;
}

type Reply = { ok: true; phase: string; rendered?: string } | { ok: false; refusals: string[]; closest?: Record<string, string> };
/** sb's call at bind: emit `todo:check` with a reply slot, read `out` right after, as the handler fills it synchronously. */
function probe(h: Harness, item: unknown, cwd: unknown, extra: Record<string, unknown> = {}) {
	const req: Record<string, unknown> = { v: 1, item, cwd, ...extra };
	h.emit("todo:check", req);
	return req.out as Reply | undefined;
}
const uidOf = (h: Harness) => snapshots(h.branch).at(-1)!.tasks[0].uid as string;

test("todo:check renders a launch's check synchronously, as it stands once the launch binds it", async (t) => {
	const dir = checkout(t, true);
	const h = load({ sessionId: "c0ffee01-parent", cwd: "/somewhere/else" });
	await h.call({ action: "create", subject: "Port the parser", check: { setup: ["npm ci"], commands: ["npm test -- parser", "npm run check"], new: [0], verdicts: [{ kind: "review", text: "fresh reviewer" }] } });
	const out = probe(h, uidOf(h), join(dir, "src"));
	assert.ok(out && out.ok && "rendered" in out, JSON.stringify(out));
	assert.equal(out.phase, "locked", "a launch into a linked worktree binds and locks it; its new command was not seen failing");
	assert.equal(out.rendered, [
		`Check #1 (locked, bound at launch to the branch checked out in ${join(dir, "src")})`,
		"  setup:  npm ci",
		"  run:    npm test -- parser  [new: run it failing first]",
		"          npm run check",
		"  how:    commit first; run each line alone with bash or MonitorCreate in",
		`          ${join(dir, "src")} on a clean head;`,
		"          one leading `cd <dir> &&` and trailing redirections are allowed;",
		"          pipes, chains, other prefixes and expansions do not count.",
		"  new:    run each [new] line once failing on a commit after the binding's start (the red-test commit), before the fix.",
		"          if the fix is in: commit a revert of it that keeps the test, run the line there, revert that commit.",
		"  verdicts: 0 review (fresh reviewer): not recorded",
		"  record: update { id: 1, verdict: { index, who, result, head } }",
	].join("\n"));
	const local = probe(h, "c0ffee01#1", dir, { resume: true });
	assert.deepEqual(local, { ...out, rendered: out.rendered.replaceAll(join(dir, "src"), dir) }, "the local item form, and a resume, read the same");
	const main = checkout(t, false);
	const draft = probe(h, uidOf(h), main);
	assert.ok(draft?.ok && draft.phase === "draft", "a launch into a main checkout does not bind a pending todo: it stays a draft");
});

test("todo:check refuses a command the launch's repository does not have, naming the closest one", async (t) => {
	const dir = checkout(t, true);
	const h = load({ sessionId: "c0ffee02-parent" });
	await h.call({ action: "create", subject: "Check it", check: { commands: ["npm run typecheck", "npm test", "./scripts/check.sh"] } });
	const out = probe(h, uidOf(h), dir);
	assert.ok(out && !out.ok, JSON.stringify(out));
	assert.equal(out.refusals.length, 2);
	assert.match(out.refusals[0], /^#1 "Check it": "npm run typecheck" is not in the repository at .*: .*package\.json has no script "typecheck"; closest: npm run check$/);
	assert.match(out.refusals[1], /"\.\/scripts\/check\.sh" is not in the repository/);
	assert.deepEqual(out.closest, { "npm run typecheck": "npm run check" });
	assert.equal(snapshots(h.branch).length, 1, "the probe writes nothing");
});

test("todo:check: no check, a verdict-only check, an unknown item, and a request of another version", async (t) => {
	const dir = checkout(t, true);
	const h = load({ sessionId: "c0ffee03-parent" });
	await h.call({ action: "create", tasks: [{ subject: "Plan" }, { subject: "Approve", check: { verdicts: [{ kind: "acceptance", text: "the boss approves" }] } }] });
	const [plan, approve] = snapshots(h.branch).at(-1)!.tasks as Array<{ uid: string }>;
	assert.deepEqual(probe(h, plan.uid, dir), { ok: true, phase: "none" });
	const verdicts = probe(h, approve.uid, dir);
	assert.ok(verdicts?.ok && verdicts.phase === "armed" && /0 acceptance \(the boss approves\): not recorded/.test(verdicts.rendered ?? ""), JSON.stringify(verdicts));
	assert.deepEqual(probe(h, "t_aaaaaaaaaa", dir), { ok: true, phase: "none" }, "an item no list holds launches as today");
	assert.deepEqual(probe(h, "c0ffee03#9", dir), { ok: true, phase: "none" });
	assert.equal(probe(h, approve.uid, dir, { v: 2 }), undefined, "another version is left unanswered");
	const bad = probe(h, approve.uid, 42);
	assert.ok(bad && !bad.ok && /cwd/.test(bad.refusals[0]), JSON.stringify(bad));
});

test("a launch's result carries the check's instructions, or why its command is refused", async (t) => {
	const dir = checkout(t, false);
	const launch = async (h: Harness, item: string) => {
		await h.fire("tool_call", { toolName: "subagent", toolCallId: "launch", input: { item } });
		const r = (await h.fire("tool_result", {
			toolName: "subagent", toolCallId: "launch", input: { item }, isError: false,
			details: { id: "child-1", name: "Worker", status: "started", item, worktree: { path: dir, paneId: "w1:p2" } },
			content: [{ type: "text", text: "started" }],
		})) as { content: Array<{ text?: string }> } | undefined;
		return r ? r.content.map((c) => c.text ?? "").join("\n") : "";
	};
	const h = load({ sessionId: "c0ffee04-parent", cwd: dir });
	await h.call({ action: "create", subject: "Port", check: { commands: ["npm run check"] } });
	const fine = await launch(h, uidOf(h));
	assert.match(fine, /^Check #1 \(draft, not bound\)$/m, fine);
	assert.match(fine, /run: {4}npm run check/);
	const m = load({ sessionId: "c0ffee05-parent", cwd: dir });
	await m.call({ action: "create", subject: "Port", check: { commands: ["npm run typecheck"] } });
	const refused = await launch(m, uidOf(m));
	assert.match(refused, /Todo check: #1 "Port": "npm run typecheck" is not in the repository at .*closest: npm run check/, refused);
	assert.doesNotMatch(refused, /^Check #1/m);
	const none = load({ sessionId: "c0ffee06-parent", cwd: dir });
	await none.call({ action: "create", subject: "Plan" });
	assert.doesNotMatch(await launch(none, uidOf(none)), /Check #|Todo check/, "a todo with no check launches as before");
});

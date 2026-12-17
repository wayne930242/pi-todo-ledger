import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { load, text, type Harness } from "./harness.ts";
import { replayLedger } from "../src/ledger/delta.ts";
import { completionProof } from "../src/ledger/nested-view.ts";
import { getState } from "../src/state/store.ts";

interface Reply {
	ok: boolean;
	count?: number;
	transferId?: string;
	unresolved?: string[];
	bind?: (manager: SessionManager) => void;
}
const request = (h: Harness, op: string, from: string, transferId?: string, to?: string) => {
	const q: { out?: Reply } = { ...{ v: 1, mode: "rotate", op, from, transferId, to }, out: undefined };
	h.emit("todo-ledger:transfer", q);
	assert.ok(q.out, `${op} must answer synchronously, including on an empty ledger`);
	return q.out;
};
const refused = (out: Reply) => {
	assert.equal(out.ok, false);
	assert.ok(out.unresolved?.[0]);
};
const ok = (out: Reply) => {
	assert.equal(out.ok, true, out.unresolved?.join("; ") ?? "ledger refused");
	return out;
};
const snapshot = (sm: SessionManager) => replayLedger(sm.getBranch())?.snapshot;
const tell = (sm: SessionManager) => sm.appendMessage({ role: "user", content: "start", timestamp: Date.now() });

async function world(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "ledger-rotation-")));
	const env = ["PI_CODING_AGENT_DIR", "PI_SUBAGENT_SESSION", "PI_SUBAGENT_PARENT_ITEM", "PI_SUBAGENT_PARENT_SESSION", "PI_SUBAGENT_ID", "HERDR_PANE_ID"];
	const saved = new Map(env.map(k => [k, process.env[k]]));
	for (const k of env) delete process.env[k];
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.HERDR_PANE_ID = "test:p1";
	const cwd = join(dir, "repo");
	const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.org", ...args], { cwd, encoding: "utf8" }).trim();
	execFileSync("git", ["init", "-q", "-b", "work", cwd]);
	git("commit", "-q", "--allow-empty", "-m", "base");
	const head = git("rev-parse", "HEAD");
	const boundBranch = { repo: cwd, ref: "work", worktree: cwd };
	const sessions = new Set<Harness>();
	t.after(async () => {
		for (const h of sessions) await h.fire("session_shutdown", { reason: "quit" });
		for (const [k, value] of saved) if (value === undefined) delete process.env[k]; else process.env[k] = value;
		rmSync(dir, { recursive: true, force: true });
	});
	const create = () => SessionManager.create(cwd, join(dir, "sessions"));
	const start = async (sm: SessionManager, previousSessionFile?: string, reason = previousSessionFile ? "new" : "startup") => {
		const h = load({ manager: sm, cwd });
		sessions.add(h);
		await h.fire("session_start", { previousSessionFile, reason });
		return { h, sm, id: h.sessionId, file: sm.getSessionFile()! };
	};
	const prepare = async (source: Awaited<ReturnType<typeof start>>) => {
		const { h, id, file } = source, attempt = randomUUID();
		const offer = ok(request(h, "prepare", id, attempt));
		assert.equal(offer.transferId, attempt);
		assert.ok(offer.bind);
		const sm = create();
		sm.newSession({ parentSession: file });
		await h.fire("session_shutdown", { reason: "new", targetSessionFile: sm.getSessionFile() });
		sessions.delete(h);
		return { sm, attempt, bind: offer.bind };
	};
	const rotate = async (source: Awaited<ReturnType<typeof start>>) => {
		const { sm, attempt, bind } = await prepare(source);
		bind(sm);
		bind(sm);
		sm.appendCustomEntry("sb", { rotation: attempt });
		assert.equal(existsSync(sm.getSessionFile()!), false, "Pi delays the first flush beyond setup");
		const dest = await start(sm, source.file);
		const ask = (op: string) => request(dest.h, op, source.id, attempt, dest.id);
		refused(ask("receipt"));
		const count = snapshot(source.sm)?.tasks.length ?? 0;
		assert.equal(ok(ask("claim")).count, count);
		const length = sm.getBranch().length;
		assert.equal(ok(ask("claim")).transferId, attempt);
		assert.equal(ok(ask("receipt")).count, count);
		assert.equal(sm.getBranch().length, length);
		assert.equal(sm.getBranch().filter(e => e.type === "custom" && e.customType === "todo/v1").length, 1);
		tell(sm);
		ok(ask("receipt"));
		return { ...dest, ask, attempt };
	};
	const sm = create();
	tell(sm);
	const first = await start(sm);
	return { dir, cwd, git, head, boundBranch, create, start, first, prepare, rotate };
}

async function run(h: Harness, command: string, fail = false) {
	const call = { toolName: "bash", toolCallId: randomUUID(), input: { command } };
	await h.fire("tool_call", call);
	await h.fire("tool_result", { ...call, content: [], isError: fail, structuredContent: { exit_code: fail ? 1 : 0 } });
}
const close = (h: Harness, id = 1, extra = {}) => h.call({ action: "update", id, status: "completed", ...extra });

test("an empty list gets a positive receipt, the old owner and a stale attempt get none", async t => {
	const { first, rotate } = await world(t);
	assert.equal(ok(request(first.h, "probe", first.id)).count, 0);
	const second = await rotate(first);
	refused(request(first.h, "abort", first.id, second.attempt));
	refused(request(second.h, "prepare", second.id, second.attempt));
	refused(request(second.h, "claim", first.id, randomUUID(), second.id));
	refused(request(second.h, "claim", first.id, second.attempt, first.id));
	const third = await rotate(second);
	refused(second.ask("receipt"));
	refused(request(third.h, "receipt", first.id, second.attempt, third.id));
});

test("prepare freezes the list; cancellation is idempotent and revokes the binder", async t => {
	const { first: { h, id }, create } = await world(t);
	const transferId = randomUUID();
	const ask = (op: string) => request(h, op, id, transferId);
	const offer = ok(ask("prepare"));
	ok(ask("prepare"));
	refused(request(h, "prepare", id, randomUUID()));
	const createTask = () => h.call({ action: "create", subject: "later" });
	assert.equal((await createTask()).isError, true);
	ok(ask("abort"));
	ok(ask("abort"));
	refused(ask("prepare"));
	assert.throws(() => offer.bind!(create()));
	assert.equal((await createTask()).isError, undefined);
});

test("two rotations retain the complete list, including pending tasks and the original red and green witnesses", async t => {
	const { first, boundBranch, head, rotate, start } = await world(t);
	await first.h.call({ action: "create", subject: "build", metadata: { boundBranch }, check: { commands: ["node check.js"], new: [0] } });
	await first.h.call({ action: "create", subject: "queue", blockedBy: [1], waitsOn: `monitor:${randomUUID()}` });
	await first.h.call({ action: "create", subject: "historical" });
	await first.h.call({ action: "delete", id: 3 });
	await run(first.h, "node check.js", true);
	await run(first.h, "node check.js");
	const original = snapshot(first.sm)!;
	const second = await rotate(first);
	const third = await rotate(second);
	assert.deepEqual(snapshot(third.sm), { ...original, sessionId: third.id });
	const runs = completionProof(third.h.ctx, original.tasks[0]);
	assert.deepEqual(runs.runs().map(r => [r.session, r.checkout, r.heads[0].sha]), [[first.id, boundBranch.worktree, head]]);
	assert.deepEqual(runs.fails().map(r => r.session), [first.id]);
	assert.equal(third.sm.getBranch().some(e => e.type === "custom" && e.customType === "todo/witness"), false);
	await third.h.fire("session_shutdown", { reason: "reload" });
	const reloaded = await start(SessionManager.open(third.file), undefined, "reload");
	ok(request(reloaded.h, "receipt", second.id, third.attempt, third.id));
	assert.match(text(await reloaded.h.call({ action: "get", id: 1 })), /shown/);
	const done = await close(reloaded.h);
	assert.equal(done.isError, undefined, text(done));
	assert.match(text(done), new RegExp(`source session ${first.id.slice(0, 8)}`));
});

test("a launch remains tied to its actual parent after two replacements, even if its child finishes late", async t => {
	const { first, create, start, boundBranch, rotate } = await world(t);
	const sm = create();
	tell(sm);
	await first.h.call({ action: "create", subject: "nested", check: { commands: ["node nested.js"] }, metadata: { boundBranch } });
	const item = snapshot(first.sm)!.tasks[0].uid!;
	await first.h.fire("tool_result", { toolName: "subagent", input: { item }, content: [], details: { status: "started", name: "worker", item, id: "run-1", sessionFile: sm.getSessionFile() } });
	const second = await rotate(first);
	const third = await rotate(second);
	sm.appendCustomEntry("todo/v1", { v: 1, sessionId: sm.getSessionId(), tasks: [], nextId: 1, parent: { session: first.file, item } });
	const child = await start(sm);
	await run(child.h, "node nested.js");
	await third.h.call({ action: "update", id: 1, metadata: { herdr: null } });
	const q: { out?: Promise<{ items: Record<string, { phase: string; completable: boolean }> }> } = { ...{ v: 1, session: third.id, items: [item], fresh: true }, out: undefined };
	third.h.emit("todo:phase", q);
	const phase = (await q.out!).items[item];
	assert.equal(phase.phase, "shown");
	assert.equal(phase.completable, true);
	const done = await close(third.h);
	assert.equal(done.isError, undefined, text(done));
	assert.match(text(done), new RegExp(`child session ${child.id.slice(0, 8)}`));
});

test("a late fallback file follows the previous launch id, not an editable path", async t => {
	const { first, create, start, boundBranch, rotate } = await world(t);
	await first.h.call({ action: "create", subject: "fallback", check: { commands: ["node fallback.js"] }, metadata: { boundBranch } });
	const item = snapshot(first.sm)!.tasks[0].uid!;
	const original = create(), fallback = create();
	tell(original);
	tell(fallback);
	await first.h.fire("tool_result", { toolName: "subagent", input: { item }, content: [], details: { status: "started", name: "worker", item, id: "run-1", sessionFile: original.getSessionFile() } });
	const third = await rotate(await rotate(first));
	fallback.appendCustomEntry("todo/v1", { v: 1, sessionId: fallback.getSessionId(), tasks: [], nextId: 1, parent: { session: first.file, item } });
	await run((await start(fallback)).h, "node fallback.js");
	assert.equal((await close(third.h)).isError, true);
	third.h.emit("subagent:run-end", { v: 1, kind: "result", id: "run-1", item, attempts: [original, fallback].map(sm => ({ sessionFile: sm.getSessionFile(), elapsed: 1 })) });
	const done = await close(third.h);
	assert.equal(done.isError, undefined, text(done));
	assert.match(text(done), new RegExp(`child session ${fallback.getSessionId().slice(0, 8)}`));
});

test("a changed source journal, directory, task, branch, or commit revokes inherited coverage, even with evidence", async t => {
	const { first, rotate, boundBranch, head, git } = await world(t);
	const task = { subject: "build", metadata: { boundBranch }, check: { commands: ["node test.js"] } };
	await first.h.call({ action: "create", ...task });
	await run(first.h, "node test.js");
	await first.h.call({ action: "create", ...task }); // the same command, but not yet a task when it ran
	const second = await rotate(first);
	const evidence = [{ command: "node test.js", result: "pass", sha: head }];
	assert.equal((await close(second.h, 2, { evidence })).isError, true);
	assert.equal((await second.h.call({ action: "update", id: 1, check: { commands: ["node other.js"], reanchor: { why: "override" } } })).isError, true);
	assert.equal((await close(second.h, 1, { evidence, subject: "different task" })).isError, true);
	assert.equal((await close(second.h, 1, { evidence, metadata: { boundBranch: { ...boundBranch, worktree: "/tmp/wrong" } } })).isError, true);
	assert.equal((await close(second.h, 1, { evidence, metadata: { boundBranch: { ...boundBranch, ref: "other" } } })).isError, true);
	const original = readFileSync(first.file, "utf8");
	writeFileSync(first.file, original.replace('"command":"node test.js"', '"command":"node nope.js"'));
	refused(second.ask("receipt"));
	assert.equal((await close(second.h, 1, { evidence })).isError, true);
	writeFileSync(first.file, original);
	ok(second.ask("receipt"));
	git("commit", "-q", "--allow-empty", "-m", "new commit");
	assert.equal((await close(second.h, 1, { evidence })).isError, true);
});

test("plain import, clear and reimport, a copied witness and metadata alone grant no proof", async t => {
	const { first, dir, rotate, create, start, boundBranch, head } = await world(t);
	await first.h.call({ action: "create", subject: "proof", metadata: { boundBranch }, check: { commands: ["node test.js"] }, evidence: [{ command: "node test.js", sha: head, result: "pass" }] });
	await run(first.h, "node test.js");
	const snapshotPath = join(dir, "copy.json");
	const { sessionId: _id, ...list } = snapshot(first.sm)!;
	writeFileSync(snapshotPath, JSON.stringify(list));
	const second = await rotate(first);
	const plain = create();
	tell(plain);
	const other = await start(plain);
	for (const { h, sm } of [other, second]) {
		if (h === second.h) await h.call({ action: "clear" });
		assert.equal((await h.call({ action: "import", path: snapshotPath })).isError, undefined);
		const witness = first.sm.getBranch().find(e => e.type === "custom" && e.customType === "todo/witness");
		assert.ok(witness?.type === "custom");
		sm.appendCustomEntry("todo/witness", witness.data);
		await h.call({ action: "update", id: 1, metadata: { herdr: { runs: [{ id: "x", name: "pretend", session: first.file }] } } });
		assert.equal((await close(h)).isError, true);
		refused(request(h, "claim", first.id, second.attempt, h.sessionId));
	}
});

test("only setup's exact target and newSession event can accept; a changed checkpoint never gets a receipt", async t => {
	const { first, create, start, prepare } = await world(t);
	await first.h.call({ action: "create", subject: "keep" });
	const { sm, attempt, bind } = await prepare(first);
	const wrong = create();
	wrong.newSession({ parentSession: first.file });
	assert.throws(() => bind(wrong));
	bind(sm);
	const dest = await start(sm, "/another.jsonl");
	refused(request(dest.h, "claim", first.id, attempt, dest.id));
	await dest.h.fire("session_shutdown", { reason: "reload" });
	const resumed = await start(sm, first.file, "resume");
	refused(request(resumed.h, "claim", first.id, attempt, dest.id));
	await resumed.h.fire("session_shutdown", { reason: "reload" });
	const exact = await start(sm, first.file);
	getState(dest.id).tasks[0].subject = "changed";
	refused(request(exact.h, "claim", first.id, attempt, dest.id));
	snapshot(sm)!.tasks[0].subject = "changed";
	refused(request(exact.h, "claim", first.id, attempt, dest.id));
});

test("a replacement verified as new can retry its claim after reload, never a different process's copy", async t => {
	const { first, prepare, start } = await world(t);
	const { sm, bind, attempt } = await prepare(first);
	bind(sm);
	const dest = await start(sm, first.file);
	tell(sm);
	await dest.h.fire("session_shutdown", { reason: "reload" });
	const reloaded = await start(SessionManager.open(dest.file), undefined, "reload");
	const ask = () => request(reloaded.h, "claim", first.id, attempt, dest.id);
	process.env.HERDR_PANE_ID = "test:p2";
	refused(ask());
	process.env.HERDR_PANE_ID = "test:p1";
	ok(ask());
});

test("a stale branch cannot accept again, and a different task cannot use its sibling's child", async t => {
	const { first, create, start, boundBranch, rotate } = await world(t);
	const child = create();
	tell(child);
	for (const subject of ["item", "other"]) await first.h.call({ action: "create", subject, check: { commands: ["node child.js"] }, metadata: { boundBranch } });
	const [task, other] = snapshot(first.sm)!.tasks;
	await first.h.fire("tool_result", { toolName: "subagent", input: { item: task.uid }, content: [], details: { status: "started", name: "worker", item: task.uid, id: "run-1", sessionFile: child.getSessionFile() } });
	child.appendCustomEntry("todo/v1", { v: 1, sessionId: child.getSessionId(), tasks: [], nextId: 1, parent: { session: first.file, item: other.uid } });
	await run((await start(child)).h, "node child.js");
	const dest = await rotate(first);
	await dest.h.call({ action: "update", id: 2, metadata: { herdr: { runs: [{ name: "worker", id: "run-1", session: child.getSessionFile() }] } } });
	assert.equal((await close(dest.h, 1)).isError, true, "wrong parent link");
	assert.equal((await close(dest.h, 2)).isError, true, "no authenticated launch");
	refused(dest.ask("receipt"));
});

test("recover an interrupted setup on the same attempt, without importing twice", async t => {
	const { first, start, prepare } = await world(t);
	await first.h.call({ action: "create", subject: "pending" });
	const { sm, bind, attempt } = await prepare(first);
	const append = sm.appendCustomEntry.bind(sm);
	sm.appendCustomEntry = (type, data) => {
		if (type === "todo/v1") throw new Error("interrupted");
		return append(type, data);
	};
	assert.throws(() => bind(sm), /interrupted/);
	sm.appendCustomEntry = append;
	const { h, id } = await start(sm, first.file);
	assert.equal((await h.call({ action: "create", subject: "not yet" })).isError, true);
	for (const op of ["claim", "claim", "receipt"]) ok(request(h, op, first.id, attempt, id));
	assert.equal(getState(id).tasks[0].subject, "pending");
	assert.equal(sm.getBranch().filter(e => e.type === "custom" && e.customType === "todo/v1").length, 1);
});

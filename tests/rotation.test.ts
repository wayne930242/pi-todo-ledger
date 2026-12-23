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
		assert.equal(existsSync(sm.getSessionFile()!), false, "Pi delays the first flush beyond setup");
		bind(sm);
		bind(sm);
		sm.appendCustomEntry("sb", { rotation: attempt });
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

test("a reservation blocks forks and tree switches, not a clean restart before replacement", async t => {
	const { first, start } = await world(t);
	const attempt = randomUUID();
	const offer = ok(request(first.h, "prepare", first.id, attempt));
	assert.deepEqual(await first.h.fire("session_before_fork", { position: "at" }), { cancel: true });
	assert.deepEqual(await first.h.fire("session_before_tree"), { cancel: true });
	await first.h.fire("session_shutdown", { reason: "reload" });
	const restarted = await start(SessionManager.open(first.file), undefined, "reload");
	assert.throws(() => offer.bind!(restarted.sm));
	ok(request(restarted.h, "probe", first.id));
	assert.equal((await restarted.h.call({ action: "create", subject: "resumed" })).isError, undefined);
});

test("an interrupted shutdown cannot leak a writer or let a possibly transferred source write", async t => {
	const { first, start, create } = await world(t);
	const target = create();
	target.newSession({ parentSession: first.file });
	const offer = ok(request(first.h, "prepare", first.id, randomUUID()));
	const append = first.sm.appendCustomEntry.bind(first.sm);
	first.sm.appendCustomEntry = (type, data) => {
		const id = append(type, data);
		if (type === "todo/rotation-out") throw new Error("lost append acknowledgement");
		return id;
	};
	await first.h.fire("session_shutdown", { reason: "new", targetSessionFile: target.getSessionFile() }).catch(() => {});
	assert.throws(() => offer.bind!(target));
	const source = await start(SessionManager.open(first.file));
	refused(request(source.h, "probe", first.id));
	assert.equal((await source.h.call({ action: "create", subject: "not the owner" })).isError, true);
});

test("a failed outgoing append before any write releases the source on verified reopen", async t => {
	const { first, start, create } = await world(t);
	const offer = ok(request(first.h, "prepare", first.id, randomUUID()));
	const target = create();
	target.newSession({ parentSession: first.file });
	first.sm.appendCustomEntry = () => { throw new Error("disk full"); };
	await first.h.fire("session_shutdown", { reason: "new", targetSessionFile: target.getSessionFile() }).catch(() => {});
	assert.throws(() => offer.bind!(target));
	ok(request((await start(SessionManager.open(first.file))).h, "probe", first.id));
});

test("process exits before the first turn: an attached or claimed ledger resumes on exactly the same attempt", async t => {
	const { first, prepare, start } = await world(t);
	await first.h.call({ action: "create", subject: "durable" });
	const { sm, bind, attempt } = await prepare(first);
	bind(sm);
	const file = sm.getSessionFile()!;
	const source = readFileSync(first.file, "utf8");
	// Each child exits without session_shutdown. Neither the old API nor the original in-memory manager survives.
	for (const reason of ["new", "startup"]) {
		execFileSync(process.execPath, ["--input-type=module", "-e", `
			import assert from "node:assert/strict";
			import { SessionManager } from "@earendil-works/pi-coding-agent";
			import { load } from "./tests/harness.ts";
			const [file, previousSessionFile, reason, transferId, from, to] = process.argv.slice(1);
			const manager = SessionManager.open(file), h = load({ manager });
			assert.equal(manager.getSessionId(), to);
			await h.fire("session_start", { reason, previousSessionFile });
			if (reason === "startup") {
				const q = { v: 1, mode: "rotate", op: "claim", transferId, from, to };
				h.emit("todo-ledger:transfer", q);
				assert.ok(q.out?.ok, JSON.stringify(q.out));
			}
			process.exit(0);
		`, file, first.file, reason, attempt, first.id, sm.getSessionId()]);
	}
	const next = await start(SessionManager.open(file));
	ok(request(next.h, "receipt", first.id, attempt, next.id));
	assert.deepEqual(snapshot(next.sm), snapshot(sm));
	assert.equal(readFileSync(first.file, "utf8"), source);
	assert.equal(next.sm.getBranch().some(e => e.type === "message"), false);
});

test("a second writer cannot claim before the first message, and the original source remains retired", async t => {
	const { first, prepare, start } = await world(t);
	await first.h.call({ action: "create", subject: "recover" });
	const { sm, bind, attempt } = await prepare(first);
	bind(sm);
	sm.appendCustomEntry("test/controller", { attempt });
	const dest = await start(sm, first.file);
	ok(request(dest.h, "claim", first.id, attempt, dest.id));
	const original = readFileSync(first.file, "utf8");
	assert.ok(existsSync(dest.file), "the claim only existed in the disposed destination manager");
	const reopened = SessionManager.open(dest.file);
	assert.deepEqual(reopened.getBranch(), sm.getBranch());
	const other = await start(reopened);
	refused(request(other.h, "claim", first.id, attempt, dest.id));
	await other.h.fire("session_shutdown", { reason: "quit" });
	await dest.h.fire("session_shutdown", { reason: "quit" });
	const next = await start(SessionManager.open(dest.file));
	for (const op of ["claim", "receipt"]) ok(request(next.h, op, first.id, attempt, dest.id));
	const source = await start(SessionManager.open(first.file));
	assert.equal((await source.h.call({ action: "create", subject: "old owner" })).isError, true);
	assert.equal(readFileSync(first.file, "utf8"), original);
	assert.equal(snapshot(next.sm)?.tasks[0].subject, "recover");
});

for (const reason of ["startup", "reload", "resume"]) {
	test(`a claimed successor reopened in another pane can write on ${reason} without repeating the handshake`, async t => {
		const { first, rotate, start } = await world(t);
		await first.h.call({ action: "create", subject: "inherited" });
		const dest = await rotate(first);
		await dest.h.fire("session_shutdown", { reason: "quit" });
		process.env.HERDR_PANE_ID = "test:p2";
		const next = await start(SessionManager.open(dest.file), undefined, reason);
		for (const op of ["claim", "receipt"]) refused(request(next.h, op, first.id, dest.attempt, dest.id));
		const created = await next.h.call({ action: "create", subject: "continued" });
		assert.equal(created.isError, undefined, text(created));
		assert.deepEqual(snapshot(SessionManager.open(dest.file))?.tasks.map(task => task.subject), ["inherited", "continued"]);
		assert.equal(ok(request(next.h, "probe", dest.id)).count, 2);
	});
}

test("another pane cannot take a live writer's journal, reopen it as new or forked, or revive its retired source", async t => {
	const { first, rotate, start } = await world(t);
	const dest = await rotate(first);
	process.env.HERDR_PANE_ID = "test:p2";
	const blocked = async (file: string, reason: string) => {
		const before = readFileSync(file, "utf8");
		const next = await start(SessionManager.open(file), first.file, reason);
		assert.equal((await next.h.call({ action: "create", subject: "not mine" })).isError, true);
		assert.equal(readFileSync(file, "utf8"), before);
		await next.h.fire("session_shutdown", { reason: "quit" });
	};
	await blocked(dest.file, "startup");
	await dest.h.fire("session_shutdown", { reason: "quit" });
	await blocked(dest.file, "new");
	await blocked(dest.file, "fork");
	await blocked(first.file, "resume");
});

test("an attached successor still needs its original pane to finish the claim", async t => {
	const { first, prepare, start } = await world(t);
	const { sm, bind, attempt } = await prepare(first);
	bind(sm);
	const dest = await start(sm, first.file);
	await dest.h.fire("session_shutdown", { reason: "quit" });
	process.env.HERDR_PANE_ID = "test:p2";
	const other = await start(SessionManager.open(dest.file));
	refused(request(other.h, "claim", first.id, attempt, dest.id));
	assert.equal((await other.h.call({ action: "create", subject: "too soon" })).isError, true);
	await other.h.fire("session_shutdown", { reason: "quit" });
	process.env.HERDR_PANE_ID = "test:p1";
	const original = await start(SessionManager.open(dest.file));
	ok(request(original.h, "claim", first.id, attempt, dest.id));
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

test("a hand-over waits out a rotation, then the successor reopens exactly that todo with its shown check intact", async t => {
	const { first, prepare, start, boundBranch } = await world(t);
	await first.h.call({ action: "create", subject: "build", metadata: { boundBranch }, check: { commands: ["node check.js"] } });
	await run(first.h, "node check.js");
	const { uid } = snapshot(first.sm)!.tasks[0];
	const car = `car:${"a".repeat(40)}`;
	const ask = (h: Harness, event: string, fields: object) => {
		const q = { v: 1, sessionId: h.sessionId, item: uid, ...fields, out: undefined as Promise<{ ok: boolean; code?: string; status?: string }> | undefined };
		h.emit(event, q);
		return q.out!;
	};
	assert.equal((await ask(first.h, "todo:hand-over", { to: car, receipt: "received", line: "train 1224ha, car aaaaaaa", at: "2026-12-23T10:00:00Z" })).ok, true);
	const { sm, attempt, bind } = await prepare(first);
	bind(sm);
	const next = await start(sm, first.file);
	const back = { link: car, reason: "gate red", at: "2026-12-23T11:00:00Z" };
	assert.equal((await ask(next.h, "todo:reopen", back)).code, "blocked");
	ok(request(next.h, "claim", first.id, attempt, next.id));
	assert.equal(snapshot(sm)!.tasks[0].handedOver!.to, car);
	assert.equal((await ask(next.h, "todo:reopen", back)).status, "in_progress");
	assert.equal((await close(next.h)).isError, undefined);
});

async function launchMonitor(h: Harness, cwd: string, monitorId = "7") {
	const command = `cd ${cwd} && node check.js`, toolCallId = randomUUID(), waitId = `monitor:${randomUUID()}`;
	const call = { toolName: "MonitorCreate", toolCallId, input: { command } };
	await h.fire("tool_call", call);
	h.emit("monitor:started", { monitorId, waitId, command, timestamp: Date.now() });
	await h.fire("tool_result", { ...call, isError: false, content: [], details: { waitId } });
	return { toolCallId, command, terminal: { monitorId, waitId, status: "completed", exitCode: 0 } };
}

async function finishMonitor(h: Harness, terminal: object) {
	// The bus is synchronous, but git confirmation in the listener is asynchronous.
	await Promise.all(h.bus.listeners("monitor:finished").map(listener => listener(terminal)));
}

test("a real MonitorCreate capture finishes once after two replacements, with its original checkout, task and actor", async t => {
	const { first, rotate, start, head, cwd, boundBranch } = await world(t);
	const task = { subject: "verify", check: { commands: ["node check.js"] }, metadata: { boundBranch } };
	await first.h.call({ action: "create", ...task });
	const { toolCallId, command, terminal } = await launchMonitor(first.h, cwd);
	await first.h.call({ action: "create", ...task }); // same command but not a task at start
	const second = await rotate(first);
	const third = await rotate(second);
	const original = readFileSync(first.file, "utf8");
	const proof = () => completionProof(third.h.ctx, snapshot(third.sm)!.tasks[0]).runs();
	await finishMonitor(first.h, terminal);
	await finishMonitor(third.h, { ...terminal, waitId: `monitor:${randomUUID()}` });
	await finishMonitor(third.h, { ...terminal, monitorId: "8" });
	await finishMonitor(third.h, { ...terminal, waitId: undefined });
	assert.deepEqual(proof(), []);
	const copied = [{ command, sha: head, result: "pass" }];
	assert.equal((await close(third.h, 1, { evidence: copied })).isError, true);
	await Promise.all([finishMonitor(third.h, terminal), finishMonitor(third.h, terminal)]);
	assert.deepEqual(proof().map(r => [r.session, r.toolCallId, r.command, r.checkout, r.heads]), [
		[first.id, toolCallId, command, cwd, [{ repo: cwd, ref: "work", sha: head }]],
	]);
	ok(third.ask("receipt")); // the controller checks again after monitor adoption
	assert.equal((await close(third.h, 2, { evidence: copied })).isError, true);
	assert.equal((await close(third.h, 1, { subject: "renamed" })).isError, true);
	await third.h.fire("session_shutdown", { reason: "reload" });
	const next = await start(SessionManager.open(third.file), undefined, "reload");
	await finishMonitor(next.h, terminal);
	assert.equal(completionProof(next.h.ctx, snapshot(next.sm)!.tasks[0]).runs().length, 1);
	assert.equal(readFileSync(first.file, "utf8"), original);
	const done = await close(next.h);
	assert.equal(done.isError, undefined, text(done));
	assert.match(text(done), new RegExp(`source session ${first.id.slice(0, 8)}`));
});

test("aborting a reservation resumes the pending git check without needing a second delivery", async t => {
	const { first, cwd, boundBranch } = await world(t);
	await first.h.call({ action: "create", subject: "cancel", check: { commands: ["node check.js"] }, metadata: { boundBranch } });
	const { terminal } = await launchMonitor(first.h, cwd);
	const finishing = finishMonitor(first.h, terminal);
	const id = randomUUID(), check = (op: string) => request(first.h, op, first.id, id);
	ok(check("prepare"));
	await finishing;
	const runs = () => completionProof(first.h.ctx, snapshot(first.sm)!.tasks[0]).runs();
	assert.deepEqual(runs(), []);
	ok(check("abort"));
	await t.waitFor(() => assert.equal(runs().length, 1), { timeout: 4000 });
});

test("the terminal is durable even if the next rotation interrupts the asynchronous checkout confirmation", async t => {
	const { first, rotate, cwd, boundBranch } = await world(t);
	await first.h.call({ action: "create", subject: "race", check: { commands: ["node check.js"] }, metadata: { boundBranch } });
	const { terminal } = await launchMonitor(first.h, cwd);
	const second = await rotate(first);
	second.h.emit("monitor:finished", terminal);
	const third = await rotate(second);
	await t.waitFor(() => assert.equal(completionProof(third.h.ctx, snapshot(third.sm)!.tasks[0]).runs().length, 1), { timeout: 4000 });
	const records = (sm: SessionManager, type: string) => sm.getBranch().filter(e => e.type === "custom" && e.customType === type);
	assert.equal(records(second.sm, "todo/monitor-finish").length, 1);
	assert.equal(records(second.sm, "todo/witness").length, 0);
	assert.equal(records(third.sm, "todo/witness").length, 1);
	ok(third.ask("receipt"));
});

test("a transferred monitor cannot prove a changed checkout or copied list", async t => {
	const { first, rotate, start, create, git, cwd, boundBranch, head } = await world(t);
	await first.h.call({ action: "create", subject: "validate", check: { commands: ["node check.js"] }, metadata: { boundBranch } });
	const { terminal, command } = await launchMonitor(first.h, cwd);
	const third = await rotate(await rotate(first));
	const copy = create();
	tell(copy);
	for (const row of [...first.sm.getBranch(), ...third.sm.getBranch()]) if (row.type === "custom") copy.appendCustomEntry(row.customType, row.data);
	const other = await start(copy);
	await finishMonitor(other.h, terminal);
	const evidence = [{ command, sha: head, result: "pass" }];
	assert.equal((await close(other.h, 1, { evidence })).isError, true);
	git("commit", "--allow-empty", "-qm", "moved while the monitor was running");
	await finishMonitor(third.h, terminal);
	assert.deepEqual(completionProof(third.h.ctx, snapshot(third.sm)!.tasks[0]).runs(), []);
	assert.equal((await close(third.h, 1, { evidence })).isError, true);
});

test("a changed local checkpoint cannot release the write hold on restart, even with unchanged entry ids", async t => {
	const { first, rotate, start } = await world(t);
	await first.h.call({ action: "create", subject: "untouched" });
	const dest = await rotate(first);
	await dest.h.fire("session_shutdown", { reason: "reload" });
	writeFileSync(dest.file, readFileSync(dest.file, "utf8").replace('"subject":"untouched"', '"subject":"changed"'));
	for (const pane of ["test:p1", "test:p2"]) {
		process.env.HERDR_PANE_ID = pane;
		const next = await start(SessionManager.open(dest.file));
		refused(request(next.h, "receipt", first.id, dest.attempt, next.id));
		assert.equal((await next.h.call({ action: "create", subject: "not yet" })).isError, true);
		await next.h.fire("session_shutdown", { reason: "quit" });
	}
});

test("a broken historical proof after reload requires a fresh check, not a permanent lock on the verified holder", async t => {
	const { first, rotate, start, cwd, boundBranch } = await world(t);
	await first.h.call({ action: "create", subject: "verify", check: { commands: ["node check.js"] }, metadata: { boundBranch } });
	await run(first.h, "node check.js");
	const dest = await rotate(first);
	await dest.h.fire("session_shutdown", { reason: "reload" });
	writeFileSync(first.file, readFileSync(first.file, "utf8").replace('"command":"node check.js"', '"command":"node nope.js"'));
	const next = await start(SessionManager.open(dest.file), undefined, "reload");
	refused(request(next.h, "receipt", first.id, dest.attempt, next.id));
	assert.equal((await close(next.h)).isError, true);
	const { terminal } = await launchMonitor(next.h, cwd);
	await finishMonitor(next.h, terminal);
	const done = await close(next.h);
	assert.equal(done.isError, undefined, text(done));
});

test("a late red belongs to the original check.new, and a stopped monitor cannot later pass", async t => {
	const { first, rotate, cwd, boundBranch } = await world(t);
	await first.h.call({ action: "create", subject: "regression", check: { commands: ["node check.js"], new: [0] }, metadata: { boundBranch } });
	const failed = await launchMonitor(first.h, cwd), stopped = await launchMonitor(first.h, cwd, "8");
	const second = await rotate(first);
	await finishMonitor(second.h, { ...failed.terminal, status: "error", exitCode: 1 });
	await finishMonitor(second.h, { ...stopped.terminal, status: "stopped", reason: "manual" });
	const third = await rotate(second);
	await finishMonitor(third.h, failed.terminal);
	await finishMonitor(third.h, stopped.terminal);
	const proof = completionProof(third.h.ctx, snapshot(third.sm)!.tasks[0]);
	assert.deepEqual(proof.fails().map(r => [r.session, r.toolCallId]), [[first.id, failed.toolCallId]]);
	assert.deepEqual(proof.runs(), []);
	await run(third.h, "node check.js");
	assert.equal((await close(third.h)).isError, undefined);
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

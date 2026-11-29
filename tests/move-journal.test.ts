import assert from "node:assert/strict";
import fs, { mkdtempSync, existsSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { loadMove } from "./move-harness.ts";
import { snapshots, text } from "./harness.ts";

const dir = mkdtempSync(join(tmpdir(), "ledger-journal-"));
process.env.PI_CODING_AGENT_DIR = dir;
after(() => rmSync(dir, { recursive: true, force: true }));

function transferFile(to: string) {
	const path = join(dir, `${to}.json`);
	writeFileSync(
		path,
		JSON.stringify({
			kind: "todo/move-v1",
			from: "source",
			to,
			moveId: randomUUID(),
			tasks: [{ id: 1, status: "pending", subject: "payload" }],
		}),
	);
	return path;
}

test("both transfers refuse before the first conversation is written and in an in-memory session", async () => {
	for (const h of [loadMove({ fresh: true }), loadMove({ manager: SessionManager.inMemory() })]) {
		await h.call({ action: "create", subject: "must stay here" });
		const journal = h.manager.getSessionFile();
		assert.ok(!journal || !existsSync(journal));
		for (const input of [
			{ action: "move", ids: [1], to: "destination" },
			{ action: "import", append: true, path: transferFile(h.sessionId) },
		]) {
			assert.match(text(await h.call(input)), /persisted session journal/);
		}
		assert.equal(h.events("todo:changed").length, 1);
		assert.ok(!journal || !existsSync(journal));
	}
});

test("partial journal append: pi can record the error result and next message, then reopen the original todos", async (t) => {
	const h = loadMove(),
		journal = h.manager.getSessionFile()!;
	await h.call({ action: "create", subject: "before ENOSPC" });
	const original = snapshots(h.branch).at(-1)!;
	const originalSize = fs.statSync(journal).size;
	const input = { action: "import", append: true, path: transferFile(h.sessionId) };
	const append = fs.appendFileSync;
	const fail = t.mock.method(fs, "appendFileSync", (path: string, data: string) => {
		append(path, Buffer.from(data).subarray(0, 40));
		throw Object.assign(new Error("ENOSPC after 40 bytes"), { code: "ENOSPC" });
	});
	syncBuiltinESMExports();
	const sync = fs.fsyncSync,
		syncedSizes: number[] = [];
	const synced = t.mock.method(fs, "fsyncSync", (fd: number) => {
		syncedSizes.push(fs.fstatSync(fd).size);
		sync(fd);
	});
	syncBuiltinESMExports();
	let reason: string;
	try {
		const r = await h.call(input);
		assert.equal(r.isError, true);
		reason = text(r);
		assert.match(reason, /ENOSPC/);
	} finally {
		fail.mock.restore();
		synced.mock.restore();
		syncBuiltinESMExports();
	}
	assert.deepEqual(syncedSizes, [originalSize]);
	const resultId = h.manager.appendMessage({
		role: "toolResult",
		toolName: "todo",
		toolCallId: "call-import",
		isError: true,
		content: [{ type: "text", text: reason }],
		timestamp: Date.now(),
	});
	h.manager.appendMessage({ role: "user", content: "Continue with the original list", timestamp: Date.now() });
	await h.fire("session_shutdown");
	const reopened = SessionManager.open(journal);
	assert.deepEqual(snapshots(reopened.getBranch()), [original]);
	assert.ok(reopened.getEntry(resultId));
	const fresh = loadMove({ manager: reopened });
	await fresh.fire("session_start");
	assert.match(text(await fresh.call({ action: "list" })), /before ENOSPC/);
	assert.match(text(await fresh.call(input)), /Appended 1/);
});

test("a failed append with extra complete bytes is rolled back and remains writable", async (t) => {
	const h = loadMove(),
		journal = h.manager.getSessionFile()!;
	const before = readFileSync(journal);
	const append = fs.appendFileSync,
		last = JSON.stringify(h.manager.getEntries().at(-1)) + "\n";
	const fail = t.mock.method(fs, "appendFileSync", () => {
		append(journal, last);
		throw new Error("append failed");
	});
	syncBuiltinESMExports();
	try {
		assert.match(text(await h.call({ action: "import", append: true, path: transferFile(h.sessionId) })), /append failed/);
	} finally {
		fail.mock.restore();
		syncBuiltinESMExports();
	}
	assert.deepEqual(readFileSync(journal), before);
	assert.match(text(await h.call({ action: "create", subject: "not blocked" })), /Created #1/);
});

test("repair failure reports both errors and fences further ledger writes", async (t) => {
	const h = loadMove(),
		input = { action: "import", append: true, path: transferFile(h.sessionId) };
	const append = fs.appendFileSync;
	const fail = t.mock.method(fs, "appendFileSync", (path: string, data: string) => {
		append(path, Buffer.from(data).subarray(0, 40));
		throw new Error("ENOSPC during append");
	});
	const cannotRepair = t.mock.method(fs, "ftruncateSync", () => {
		throw new Error("EIO during truncate");
	});
	syncBuiltinESMExports();
	try {
		const r = await h.call(input);
		assert.equal(r.isError, true);
		assert.match(text(r), /ENOSPC.*EIO during truncate.*writes blocked/);
	} finally {
		fail.mock.restore();
		cannotRepair.mock.restore();
		syncBuiltinESMExports();
	}
	assert.match(text(await h.call({ action: "create", subject: "blocked" })), /writes blocked/);
});

test("a clean append refusal with no prior snapshot leaves the target writable", async () => {
	let fail = true;
	const h = loadMove({ failAppend: () => fail }),
		input = { action: "import", append: true, path: transferFile(h.sessionId) };
	const journal = h.manager.getSessionFile()!,
		before = readFileSync(journal);
	assert.match(text(await h.call(input)), /disk full/);
	assert.deepEqual(readFileSync(journal), before);
	fail = false;
	assert.match(text(await h.call(input)), /Appended 1/);
});

test("a failed fsync restores the destination receipt and tasks before the next ordinary create", async (t) => {
	const h = loadMove();
	const input = { action: "import", append: true, path: transferFile(h.sessionId) };
	const fail = t.mock.method(fs, "fsyncSync", () => {
		throw new Error("injected fsync failure");
	});
	syncBuiltinESMExports();
	try {
		assert.match(text(await h.call(input)), /fsync failure/);
	} finally {
		fail.mock.restore();
		syncBuiltinESMExports();
	}
	const create = await h.call({ action: "create", subject: "later" });
	assert.match(text(create), /Created #2/);
	assert.match(text(await h.call(input)), /already imported/i);
	assert.deepEqual(
		snapshots(h.branch)
			.at(-1)!
			.tasks.map((t) => t.subject),
		["payload", "later"],
	);
});

test("a failed source sync leaves a recoverable tombstone, not a second move", async (t) => {
	const h = loadMove();
	await h.call({ action: "create", subject: "source task" });
	const input = { action: "move", ids: [1], to: "destination" };
	const fail = t.mock.method(fs, "fsyncSync", () => {
		throw new Error("source sync failed");
	});
	syncBuiltinESMExports();
	try {
		const r = await h.call(input);
		assert.match(text(r), /source sync failed/);
		assert.equal((r.details as { movePath?: string }).movePath, undefined);
	} finally {
		fail.mock.restore();
		syncBuiltinESMExports();
	}
	assert.match(text(await h.call({ action: "list" })), /\[moved\]/);
	await h.call({ action: "create", subject: "later" });
	const count = snapshots(h.branch).length;
	const r = await h.call(input);
	assert.match(text(r), /Already moved/);
	assert.equal(snapshots(h.branch).length, count);
});

test("retry confirms the raw receipt entry, not a normalized legacy graph from branch replay", async () => {
	const h = loadMove(),
		path = transferFile(h.sessionId);
	const file = JSON.parse(readFileSync(path, "utf8"));
	file.tasks[0].metadata = { graph: "single-loop" };
	writeFileSync(path, JSON.stringify(file));
	const input = { action: "import", append: true, path };
	assert.match(text(await h.call(input)), /Appended/);
	h.manager.appendCustomEntry("later", "after receipt");
	assert.match(text(await h.call(input)), /already imported/i);
	assert.equal(snapshots(h.branch).length, 1);
});

test("unreadable post-append state blocks all later ledger writes", async (t) => {
	const h = loadMove();
	const input = { action: "import", append: true, path: transferFile(h.sessionId) };
	const damage = t.mock.method(fs, "fsyncSync", () => {
		truncateSync(h.manager.getSessionFile()!, 0);
		throw new Error("damaged journal");
	});
	syncBuiltinESMExports();
	try {
		assert.match(text(await h.call(input)), /damaged journal/);
	} finally {
		damage.mock.restore();
		syncBuiltinESMExports();
	}
	assert.match(text(await h.call({ action: "create", subject: "must not overwrite" })), /writes blocked/);
	assert.match(text(await h.call({ action: "clear" })), /writes blocked/);
	assert.equal(readFileSync(h.manager.getSessionFile()!).length, 0);
});

test("an append acknowledgement without journal bytes cannot publish a move or acknowledge receipt", async () => {
	const h = loadMove();
	await h.call({ action: "create", subject: "persistent first" });
	// Simulate a host acknowledging append in memory instead of writing the session file.
	h.manager.appendCustomEntry = () => "not-written";
	for (const input of [
		{ action: "move", ids: [1], to: "destination" },
		{ action: "import", append: true, path: transferFile(h.sessionId) },
	]) {
		const r = await h.call(input);
		assert.equal(r.isError, true);
		assert.match(text(r), /not confirmed/);
	}
	assert.equal(h.events("todo:changed").length, 1);
});

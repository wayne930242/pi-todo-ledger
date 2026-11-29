import assert from "node:assert/strict";
import { mkdtempSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { loadMove } from "./move-harness.ts";
import { text } from "./harness.ts";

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

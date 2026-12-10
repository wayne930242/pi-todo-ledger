import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readSessionLedger, tailStats } from "../src/ledger/session-tail.ts";

// Review carry-over R3C-F002: a parent reads its children's journals on a todo call (completion, get). A child's journal can be large,
// so the read is bounded: lines that hold no ledger entry are not parsed, and a later read takes only the bytes appended since.

const SESSION = "0accb6d1-4380-4d51-a6d7-81dd0408d82f";
const SHA = "c986d17a7fc4eac254bba796e7ddf6d2025b50b7";

/** A line as pi writes it: an ordinary entry puts `id` and `parentId` first, a custom one after its data. */
const message = (id: string, parentId: string | null, size: number) =>
	JSON.stringify({ type: "message", id, parentId, timestamp: "2026-12-10T00:00:00.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "call", parentId: "nested", text: "x".repeat(size) }] } });
const custom = (customType: string, data: unknown, id: string, parentId: string | null) =>
	JSON.stringify({ type: "custom", customType, data, id, parentId, timestamp: "2026-12-10T00:00:00.000Z" });
const customMessage = (id: string, parentId: string) =>
	JSON.stringify({ type: "custom_message", customType: "memory", content: "big", display: true, details: { id: "inner", parentId: "nested" }, id, parentId, timestamp: "2026-12-10T00:00:00.000Z" });
const witness = (command: string) => ({ v: 1, session: SESSION, toolCallId: `call-${command}`, command, at: "2026-12-10T00:00:00.000Z", heads: [{ repo: "/r/.git", ref: "feat/x", sha: SHA }] });
const snapshot = { v: 1, tasks: [], nextId: 1, parent: { session: "/parent.jsonl", item: "t_aaaaaaaaaa" } };

function journal(t: TestContext, lines: string[]) {
	const dir = mkdtempSync(join(tmpdir(), "ledger-tail-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "child.jsonl");
	writeFileSync(file, `${lines.join("\n")}\n`);
	return file;
}

test("a large child journal is read without parsing its other lines, and again only from where the last read stopped", (t) => {
	const lines = [JSON.stringify({ type: "session", version: 3, id: SESSION, timestamp: "2026-12-10T00:00:00.000Z", cwd: "/w" })];
	let parent: string | null = null;
	for (let i = 0; i < 4000; i++) {
		lines.push(message(`m${i}`, parent, 4096));
		parent = `m${i}`;
	}
	lines.push(customMessage("cm", parent!), custom("todo/v1", snapshot, "s1", "cm"), custom("todo/witness", witness("npm test"), "w1", "s1"));
	const file = journal(t, lines);
	const before = { ...tailStats };
	const first = readSessionLedger(file);
	assert.ok(typeof first !== "string", String(first));
	assert.equal(first.id, SESSION);
	assert.deepEqual(first.snapshot, snapshot);
	assert.deepEqual(first.runs.map((r) => r.command), ["npm test"]);
	assert.ok(tailStats.parsed - before.parsed <= 4, `parsed ${tailStats.parsed - before.parsed} lines of ${lines.length}: only the header and ledger entries`);

	const added = `${custom("todo/witness", witness("npm run check"), "w2", "w1")}\n`;
	appendFileSync(file, added);
	const mid = { ...tailStats };
	const second = readSessionLedger(file);
	assert.ok(typeof second !== "string");
	assert.deepEqual(second.runs.map((r) => r.command), ["npm test", "npm run check"]);
	assert.ok(tailStats.bytes - mid.bytes <= Buffer.byteLength(added) + 256, `read ${tailStats.bytes - mid.bytes} bytes for an append of ${Buffer.byteLength(added)}`);
	assert.equal(readSessionLedger(file), second, "an unchanged file is not read again");
});

test("an incremental read keeps the current branch, and a rewritten journal is read again from the start", (t) => {
	const header = JSON.stringify({ type: "session", version: 3, id: SESSION, timestamp: "2026-12-10T00:00:00.000Z", cwd: "/w" });
	const file = journal(t, [header, message("a", null, 10), custom("todo/witness", witness("npm test"), "w1", "a")]);
	const read = () => {
		const l = readSessionLedger(file);
		assert.ok(typeof l !== "string", String(l));
		return l.runs.map((r) => r.command);
	};
	assert.deepEqual(read(), ["npm test"]);
	// pi branches back to `a` (after /tree): the witness is on the abandoned branch.
	appendFileSync(file, `${message("b", "a", 10)}\n`);
	assert.deepEqual(read(), []);
	// Rewritten in place, longer than before: the prefix changed, so the read starts over.
	writeFileSync(file, `${[header, message("z", null, 400), custom("todo/witness", witness("npm run check"), "w9", "z")].join("\n")}\n`);
	assert.deepEqual(read(), ["npm run check"]);
	// A line still being written is left for the next read.
	const partial = custom("todo/witness", witness("make check"), "w10", "w9");
	appendFileSync(file, partial.slice(0, 40));
	assert.deepEqual(read(), ["npm run check"]);
	appendFileSync(file, `${partial.slice(40)}\n`);
	assert.deepEqual(read(), ["npm run check", "make check"]);
});

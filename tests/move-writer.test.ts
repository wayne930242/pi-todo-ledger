import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { loadMove } from "./move-harness.ts";
import { snapshots, text } from "./harness.ts";

const dir = mkdtempSync(join(tmpdir(), "transfer-writers-"));
process.env.PI_CODING_AGENT_DIR = dir;
after(() => rmSync(dir, { recursive: true, force: true }));

/** Reopen the very same journal in a separate process rather than simulating contention in a single event loop. */
const other = (journal: string, file: string) =>
	JSON.parse(
		execFileSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
import {SessionManager} from '@earendil-works/pi-coding-agent'; import {loadMove} from './tests/move-harness.ts';
const manager=SessionManager.open(process.argv[1]);const h=loadMove({manager});await h.fire('session_start');
const r=await h.call({action:'import',append:true,path:process.argv[2]});console.log(JSON.stringify({error:r.isError,text:r.content[0].text}));
`,
				journal,
				file,
			],
			{ encoding: "utf8" },
		),
	);

test("an abruptly dead writer can be replaced, but an unknown owner fails closed", async () => {
	const h = loadMove();
	const journal = h.manager.getSessionFile()!,
		file = join(dir, "after-crash.json");
	writeFileSync(
		file,
		JSON.stringify({
			kind: "todo/move-v1",
			from: "sender",
			to: h.sessionId,
			moveId: randomUUID(),
			tasks: [{ id: 2, status: "pending", subject: "after crash" }],
		}),
	);
	const before = new Set(readdirSync(dirname(journal)));
	assert.throws(
		() =>
			execFileSync(process.execPath, [
				"--input-type=module",
				"-e",
				`
		import {SessionManager} from '@earendil-works/pi-coding-agent';import {loadMove} from './tests/move-harness.ts';
		const h=loadMove({manager:SessionManager.open(process.argv[1])});await h.fire('session_start');process.kill(process.pid,'SIGKILL');`,
				journal,
			]),
		(e: unknown) => (e as { signal?: string }).signal === "SIGKILL",
	);
	const added = readdirSync(dirname(journal)).filter((n) => !before.has(n));
	assert.equal(added.length, 1);
	assert.match(added[0]!, /^\.todo-move-writers-[a-f0-9]{64}$/);
	const claimDir = join(dirname(journal), added[0]!);
	assert.equal(readdirSync(claimDir).length, 1);
	assert.match(other(journal, file).text, /Appended 1/);
	mkdirSync(claimDir, { recursive: true });
	writeFileSync(join(claimDir, "unknown"), "");
	assert.match(other(journal, file).text, /unknown journal writer/);
});

test("a 215-byte and a maximum-length session id can receive in real pi journals", async () => {
	for (const size of [215, 224]) {
		const src = loadMove(),
			dest = loadMove({ sessionId: "a".repeat(size) });
		await dest.fire("session_start");
		await src.call({ action: "create", subject: "long destination" });
		const sent = await src.call({ action: "move", ids: [1], to: dest.sessionId });
		assert.match(text(sent), /Moved/);
		const received = await dest.call({ action: "import", append: true, path: (sent.details as { movePath: string }).movePath });
		assert.match(text(received), /Appended 1/);
		await dest.fire("session_shutdown");
	}
});

test("oversize ids fail before tombstoning at the pi filename component limit", async () => {
	const h = loadMove();
	await h.call({ action: "create", subject: "stays here" });
	for (const size of [225, 260]) {
		assert.match(text(await h.call({ action: "move", ids: [1], to: "a".repeat(size) })), /destination.*too long/);
		assert.equal(snapshots(h.branch).length, 1);
		assert.equal(snapshots(h.branch)[0]!.tasks[0]!.status, "pending");
	}
});

test("a second live process cannot receive into an already owned target journal, even before its first move", async () => {
	const owner = loadMove();
	await owner.fire("session_start");
	const journal = owner.manager.getSessionFile()!,
		file = join(dir, "parcel.json");
	writeFileSync(
		file,
		JSON.stringify({
			kind: "todo/move-v1",
			from: "sender",
			to: owner.sessionId,
			moveId: randomUUID(),
			tasks: [{ id: 1, status: "pending", subject: "single credit" }],
		}),
	);
	const second = other(journal, file);
	assert.equal(second.error, true);
	assert.match(second.text, /another live writer/);
	assert.match(text(await owner.call({ action: "import", append: true, path: file })), /Appended 1/);
	assert.equal(snapshots(owner.branch).length, 1);
	assert.match(other(journal, file).text, /another live writer/);
	await owner.fire("session_shutdown");
	assert.match(other(journal, file).text, /already imported/i);
});

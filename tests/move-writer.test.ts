import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
	assert.equal(readdirSync(journal + ".todo-move-writers").length, 1);
	assert.match(other(journal, file).text, /Appended 1/);
	mkdirSync(journal + ".todo-move-writers", { recursive: true });
	writeFileSync(join(journal + ".todo-move-writers", "unknown"), "");
	assert.match(other(journal, file).text, /unknown journal writer/);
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

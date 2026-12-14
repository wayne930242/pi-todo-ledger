import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { TodoParamsSchema } from "../src/tool/types.ts";
import { renderTodoResult } from "../src/view/format.ts";
import { type Harness, load, snapshots, text } from "./harness.ts";
import { loadMove } from "./move-harness.ts";

const uuid = "254e8f04-84f2-4af2-b1f7-3b256156cc64";
const monitor = `monitor:${uuid}`;
const loop = "loop:ac5bdad4-5046-4339-8e71-3bc92430d913";
const until = "2099-03-03T10:00:00+08:00";
const links = "car:8123abc todo:abcd1234#4";
interface Wait { uid: string; id: number; waitsOn?: string; until?: string }
function query(h: Harness) {
	const req: { v: 1; out?: { sessionId: string; waits: Wait[] } } = { v: 1 };
	h.emit("todo:waits", req);
	return req.out;
}

for (const kind of ["monitor", "loop"]) {
	test(`${kind}: only a standalone canonical lowercase UUIDv4 may use the reserved prefix`, async () => {
		const h = load();
		const good = `${kind}:${uuid}`;
		const bad = ["", "1", "#1", uuid.toUpperCase(), uuid.slice(1), `${uuid}a`, uuid.replaceAll("-", ""), ` ${uuid}`,
			...Array.from("0123456789abcdef").filter(v => v !== "4").map(v => uuid.replace("-4af2", `-${v}af2`)),
			...Array.from("01234567cdef").map(v => uuid.replace("-b1f7", `-${v}1f7`))];
		for (const waitsOn of [...bad.map(id => `${kind}:${id}`), `${kind.toUpperCase()}:${uuid}`, `${kind} :${uuid}`,
			`${good} extra`, `${good} ${links}`, `${links}\t${good}`, `${good}\n${loop}`, `${good},${monitor}`]) {
			const result = await h.call({ action: "create", subject: "held", waitsOn });
			assert.match(text(result), /^Error: waitsOn.*monitor:<uuid>.*loop:<uuid>.*UUIDv4/, waitsOn);
		}
		assert.deepEqual(snapshots(h.branch), []);
		assert.deepEqual(h.events("todo:changed"), []);
	});
}

test("wrapping a reserved wait never turns it into prose, but word suffixes remain prose", async () => {
	const h = load();
	for (const ref of [monitor, loop]) {
		for (const [open, close] of ["``", "''", '""', "()", "[]", "{}", "“”", "「」", "（）"]) {
			const waitsOn = `${open}${ref}${close}`;
			for (const input of [{ waitsOn }, { metadata: { waitsOn: `check ${waitsOn}` } }]) {
				const result = await h.call({ action: "create", subject: "held", ...input });
				assert.match(text(result), /^Error: waitsOn/, waitsOn);
			}
		}
	}
	assert.deepEqual(snapshots(h.branch), []);
	for (const waitsOn of ["submonitor:busy", "my_loop:7", "迴圈loop:7", "pre-monitor:busy"]) {
		const result = await h.call({ action: "create", subject: "manual", waitsOn });
		assert.match(text(result), /manual follow-up/i, waitsOn);
	}
});

test("explicit metadata and batch writes cannot bypass wait validation; an update cannot partially commit", async () => {
	const h = load();
	await h.call({ action: "create", subject: "held", waitsOn: monitor });
	for (const invalid of [{ waitsOn: "loop:7" }, { metadata: { waitsOn: "monitor:busy" } }, { metadata: { waitsOn: "(loop:7)" } }]) {
		const batch = await h.call({ action: "create", tasks: [{ subject: "ok", waitsOn: loop }, { subject: "bad", ...invalid }] });
		assert.match(text(batch), /^Error: tasks\[1\]: waitsOn/);
		const update = await h.call({ action: "update", id: 1, owner: "other", ...invalid });
		assert.match(text(update), /^Error: waitsOn/);
	}
	assert.equal(snapshots(h.branch).length, 1);
	assert.equal(h.events("todo:changed").length, 1);
});

test("tool text and cards mark prose for manual follow-up without inferring links, monitors or schedules", async () => {
	const h = load();
	const theme = { fg: (_color: string, s: string) => s } as Theme;
	const prose = `check monitor 7 after CI at 09:00 ${links}`;
	const create = await h.call({ action: "create", subject: "held", waitsOn: prose });
	for (const r of [create, await h.call({ action: "update", id: 1, until }), await h.call({ action: "get", id: 1 }), await h.call({ action: "list" })]) {
		for (const body of [text(r), renderTodoResult(r, theme).render(300).join("\n")]) {
			assert.ok(body.includes(prose), body);
			assert.match(body, /manual follow-up/i);
		}
		assert.doesNotMatch(text(r), /monitor:<uuid>|loop:<uuid>/);
	}
	for (const waitsOn of [monitor, loop, links, "train:2026-12-09-a", "ticket:MP-1", "release:app/prod@1", "item:p_k7wrx2jzfq", "todo:t_k7wrx2jzfq", null]) {
		const r = await h.call({ action: "update", id: 1, waitsOn });
		assert.doesNotMatch(text(r), /manual|Error:/i);
		if (waitsOn) assert.ok(text(r).includes(waitsOn));
	}
	const field = TodoParamsSchema.properties.waitsOn;
	assert.ok("description" in field && typeof field.description === "string");
	assert.match(field.description, /monitor:<uuid>.*loop:<uuid>.*UUIDv4/);
});

test("todo:waits answers synchronously inside todo:changed, scoped to the active runtime and detached from its ledger", async t => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.parse(until) - 1 });
	const h = load(), other = load();
	assert.equal(query(h), undefined);
	const seen: unknown[] = [];
	h.bus.on("todo:changed", () => seen.push(query(h)));
	await h.fire("session_start");
	await other.fire("session_start");
	await other.call({ action: "create", subject: "private", waitsOn: "other" });
	assert.deepEqual(seen, [{ sessionId: h.sessionId, waits: [] }]);
	await h.call({ action: "create", tasks: [
		{ subject: "a", waitsOn: ` ${monitor} `, until, metadata: { secret: "not returned" } },
		{ subject: "b", metadata: { waitsOn: loop } }, { subject: "time", until }, { subject: "bare" },
		{ subject: "sb", waitsOn: links }, { subject: "manual", waitsOn: "customer" },
	] });
	await h.call({ action: "update", id: 2, status: "in_progress" });
	const tasks = snapshots(h.branch).at(-1)!.tasks;
	const row = (id: number, mark: Partial<Wait>) => ({ id, uid: tasks[id - 1].uid, ...mark });
	const expected = { sessionId: h.sessionId, waits: [row(1, { waitsOn: monitor, until }), row(2, { waitsOn: loop }),
		row(3, { until }), row(5, { waitsOn: links }), row(6, { waitsOn: "customer" })] };
	assert.deepEqual(seen.at(-1), expected);
	const length = h.branch.length;
	const out = query(h)!;
	assert.deepEqual(out, expected);
	out.waits[0].waitsOn = "mutated";
	out.waits.pop();
	assert.deepEqual(query(h), expected);
	assert.equal(h.branch.length, length);
	assert.equal(seen.length, 3);
	for (const req of [{ v: 2 }, {}, Object.freeze({ v: 1 }), { v: 1, out: false }, { v: 1, out: null }]) {
		const before = structuredClone(req);
		h.emit("todo:waits", req);
		assert.deepEqual(req, before);
	}
	h.emit("todo:waits", null);
	t.mock.timers.tick(1);
	assert.deepEqual(query(h)?.waits.map(w => w.id), [1, 2, 5, 6]);
	await h.call({ action: "update", id: 1, waitsOn: null });
	await h.call({ action: "update", id: 2, status: "completed" });
	await h.call({ action: "delete", id: 5 });
	assert.deepEqual(query(h)?.waits, [row(6, { waitsOn: "customer" })]);
	await h.call({ action: "clear" });
	assert.deepEqual(query(h)?.waits, []);
	await h.fire("session_shutdown");
	assert.equal(query(h), undefined);
	assert.equal(query(other)?.waits[0].waitsOn, "other");
	await other.fire("session_shutdown");
});

test("snapshot copy and replay preserve old marks without inventing task identities or revalidating unrelated edits", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "wait-copy-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const h = load({ cwd });
	await h.fire("session_start");
	const tasks = [
		{ id: 1, subject: "legacy", status: "pending", metadata: { waitsOn: "monitor:old" } },
		{ id: 2, uid: "t_abcdefghij", subject: "copy", status: "pending", metadata: { waitsOn: loop, until } },
		{ id: 3, subject: "closed", status: "completed", metadata: { waitsOn: monitor } },
	];
	writeFileSync(join(cwd, "copy.json"), JSON.stringify({ v: 1, nextId: 4, tasks }));
	assert.match(text(await h.call({ action: "import", path: "copy.json" })), /Imported 3 tasks/);
	const expected = [{ id: 1, uid: "", waitsOn: "monitor:old" }, { id: 2, uid: "t_abcdefghij", waitsOn: loop, until }];
	assert.deepEqual(query(h)?.waits, expected);
	const mark = h.branch.length;
	assert.match(text(await h.call({ action: "update", id: 1, owner: "me" })), /manual follow-up/i);
	assert.equal(snapshots(h.branch).at(-1)!.tasks[0].uid, undefined);
	await h.call({ action: "clear" });
	h.branch.splice(mark);
	await h.fire("session_tree");
	assert.deepEqual(query(h)?.waits, expected);
	await h.fire("session_shutdown");
});

test("a move transfers both wait identifiers and uids once, even after local renumbering, retry and replay", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "wait-move-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = cwd;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(cwd, { recursive: true, force: true });
	});
	const a = loadMove(), b = loadMove();
	await a.fire("session_start");
	await b.fire("session_start");
	await a.call({ action: "create", tasks: [{ subject: "ci", waitsOn: monitor, until }, { subject: "timer", waitsOn: loop }] });
	const [one, two] = snapshots(a.branch).at(-1)!.tasks;
	await b.call({ action: "create", subject: "existing" });
	const moved = await a.call({ action: "move", ids: [1, 2], to: b.sessionId });
	assert.match(text(moved), /Moved/);
	const path = (moved.details as { movePath: string }).movePath;
	const append = { action: "import", append: true, path };
	assert.match(text(await b.call(append)), /Appended 2/);
	assert.match(text(await b.call(append)), /already imported/i);
	await a.fire("session_compact");
	await b.fire("session_tree");
	assert.deepEqual(query(a), { sessionId: a.sessionId, waits: [] });
	assert.deepEqual(query(b), { sessionId: b.sessionId, waits: [
		{ id: 2, uid: one.uid, waitsOn: monitor, until }, { id: 3, uid: two.uid, waitsOn: loop },
	] });
	await a.fire("session_shutdown");
	await b.fire("session_shutdown");
});

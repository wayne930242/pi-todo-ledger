import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { noteSessionFile, rollupLabel, rollupRoot, rollupsOf } from "../src/ledger/rollup-read.ts";

function panel(t: TestContext) {
	const prev = process.env.PI_CODING_AGENT_DIR;
	const root = fs.mkdtempSync(join(tmpdir(), "rollup-panel-"));
	process.env.PI_CODING_AGENT_DIR = root;
	const task = { id: 1, uid: "t_aaaaaaaaaa", subject: "child", status: "pending" as const };
	const session = join(root, "parent.jsonl"), dir = join(rollupRoot(), task.uid);
	noteSessionFile("parent", session);
	const stats = t.mock.method(fs, "statSync");
	syncBuiltinESMExports();
	t.mock.timers.enable({ apis: ["Date"], now: 1000 });
	t.after(() => {
		stats.mock.restore();
		syncBuiltinESMExports();
		noteSessionFile("parent", undefined);
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prev;
		fs.rmSync(root, { recursive: true, force: true });
	});
	const publish = () => {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(join(dir, "child.json"), JSON.stringify({ v: 1, parent: { session, item: task.uid }, run: null, done: 1, total: 2, phase: "armed", head: null, at: "now" }));
	};
	return {
		label: () => rollupLabel("parent", task), list: () => rollupsOf("parent", task), publish,
		remove: () => fs.rmSync(dir, { recursive: true }), stats: () => stats.mock.calls.filter(c => c.arguments[0] === dir).length,
	};
}

test("a panel stats each rollup directory once per second, including absent directories", t => {
	const p = panel(t);
	for (let i = 0; i < 10; i++) {
		assert.equal(p.label(), undefined);
		t.mock.timers.tick(100);
	}
	p.publish();
	for (let i = 0; i < 10; i++) {
		assert.equal(p.label(), "child: 1/2, armed");
		t.mock.timers.tick(100);
	}
	assert.equal(p.stats(), 2);
	p.remove();
	assert.equal(p.label(), undefined);
});

test("an explicit read sees a child immediately; a clock rollback cannot extend a panel hit", t => {
	const p = panel(t);
	assert.equal(p.label(), undefined);
	p.publish();
	assert.equal(p.list()[0]?.done, 1);
	assert.equal(p.label(), "child: 1/2, armed");
	p.remove();
	t.mock.timers.setTime(500);
	assert.equal(p.label(), undefined);
	assert.equal(p.stats(), 3);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { legacyCheck, renderAnchor } from "../src/ledger/check.ts";
import { VERDICT_KINDS } from "../src/tool/types.ts";
import { readsAsProse } from "./close-guard-prose.ts";
import { isSnapshotV1 } from "../src/ledger/schema.ts";
import { load, snapshots, text } from "./harness.ts";

const last = (h: ReturnType<typeof load>, i = 0) => snapshots(h.branch).at(-1)!.tasks[i];

test("a check is stored on the task, renders the anchor, and matches the schema", async () => {
	const h = load();
	const check = {
		setup: ["npm ci"],
		commands: ["npm test -- parser", "npm  run check"],
		verdicts: [{ kind: "review", text: "fresh reviewer, P0/P1 = 0, runs `npm test`" }],
		new: [0],
	};
	const r = await h.call({ action: "create", subject: "Port the parser", check });
	assert.equal(r.isError, undefined, text(r));
	const task = last(h);
	assert.deepEqual(task.check, { ...check, commands: ["npm test -- parser", "npm run check"] });
	assert.equal(task.anchor, "`npm test -- parser` `npm run check` · Review verdict: fresh reviewer, P0/P1 = 0, runs 'npm test' · setup: npm ci");
	assert.ok(isSnapshotV1(snapshots(h.branch).at(-1)), "the snapshot with a check matches the published schema");
});

test("tasks[] items take check, and a top-level check beside tasks[] is refused", async () => {
	const h = load();
	const r = await h.call({ action: "create", tasks: [{ subject: "A", check: { verdicts: [{ kind: "acceptance", text: "the boss approves" }] } }, { subject: "B" }] });
	assert.equal(r.isError, undefined, text(r));
	assert.equal(last(h).anchor, "Acceptance verdict: the boss approves");
	const top = await h.call({ action: "create", tasks: [{ subject: "C" }], check: { commands: ["npm test"] } });
	assert.match(text(top), /^Error: .*check on each item/);
});

test("a check's shape is refused at set time, one rule per field", async () => {
	const h = load();
	const cases: Array<[Record<string, unknown>, RegExp]> = [
		[{ commands: ["npm test && npm run check"] }, /check\.commands\[0\] .* is not one command/],
		[{ commands: ["main"] }, /is not one command/],
		[{ commands: ["`npm test`"] }, /backticks/],
		[{ setup: ["npm ci | tee log"], commands: ["npm test"] }, /check\.setup\[0\]/],
		[{ verdicts: [{ kind: "vibe", text: "x" }] }, /check\.verdicts\[0\] must be \{ kind: review \| visual \| acceptance \| other, text \}/],
		[{ commands: ["npm test"], new: [1] }, /check\.new names index 1/],
		[{ setup: ["npm ci"] }, /at least one command or verdict/],
		[{ commands: ["npm test"], recorded: [] }, /unknown field "recorded".*verdict parameter/],
		[{ commands: ["npm test"], reanchor: { why: "x", from: [] } }, /check\.reanchor must be \{ why \}/],
	];
	for (const [check, why] of cases) {
		const r = await h.call({ action: "create", subject: "x", check });
		assert.match(text(r), /^Error: /, JSON.stringify(check));
		assert.match(text(r), why, JSON.stringify(check));
	}
	const both = await h.call({ action: "create", subject: "x", anchor: "`npm test`", check: { commands: ["npm test"] } });
	assert.match(text(both), /check or anchor, not both/);
	assert.equal(snapshots(h.branch).length, 0, "no refused create was written");
});

test("update replaces each given field of the check and re-renders the anchor; anchor is no longer set by hand", async () => {
	const h = load();
	await h.call({ action: "create", subject: "x", check: { commands: ["npm test"], verdicts: [{ kind: "visual", text: "screenshot" }] } });
	const r = await h.call({ action: "update", id: 1, check: { setup: ["npm ci"] } });
	assert.equal(r.isError, undefined, text(r));
	assert.deepEqual(last(h).check, { setup: ["npm ci"], commands: ["npm test"], verdicts: [{ kind: "visual", text: "screenshot" }] });
	assert.equal(last(h).anchor, "`npm test` · Visual verdict: screenshot · setup: npm ci");
	const hand = await h.call({ action: "update", id: 1, anchor: "`npm run check`" });
	assert.match(text(hand), /^Error: .*rendered from its check; update check instead/);
});

test("a legacy string anchor reads as a check: command parts, then the rest as one other verdict", () => {
	assert.deepEqual(legacyCheck("`npm run check` `npm test`"), { commands: ["npm run check", "npm test"] });
	assert.deepEqual(legacyCheck("`npm test` passes on `feat/x`"), { commands: ["npm test"], verdicts: [{ kind: "other", text: "passes on `feat/x`" }] });
	assert.deepEqual(legacyCheck("make sure tests pass"), { verdicts: [{ kind: "other", text: "make sure tests pass" }] });
	assert.equal(legacyCheck(undefined), undefined);
});

test("setting a check on a legacy-anchored todo starts from the anchor read as a check", async () => {
	const h = load();
	await h.call({ action: "create", subject: "x", anchor: "`npm test` and the boss likes it" });
	const r = await h.call({ action: "update", id: 1, check: { setup: ["npm ci"] } });
	assert.equal(r.isError, undefined, text(r));
	assert.deepEqual(last(h).check, { commands: ["npm test"], verdicts: [{ kind: "other", text: "and the boss likes it" }], setup: ["npm ci"] });
});

test("a list with checks replays after reload", async () => {
	const h = load();
	await h.call({ action: "create", subject: "x", check: { commands: ["npm test"] } });
	const reloaded = load({ sessionId: h.sessionId, branch: h.branch });
	await reloaded.fire("session_start", {});
	const got = await reloaded.call({ action: "get", id: 1 });
	assert.match(text(got), /anchor: `npm test`/);
	assert.deepEqual((reloaded.events("todo:changed")[0] as { tasks: Array<{ check: unknown }> }).tasks[0].check, { commands: ["npm test"] });
});

test("a verdict-only anchor reads as prose to the close guard, a version 1 reader, so it is never taken as a command (R-F002)", () => {
	assert.equal(readsAsProse("review: fresh reviewer", ""), false, "the copied rule reproduces the old rendering's misreading");
	for (const kind of VERDICT_KINDS) {
		const anchor = renderAnchor({ verdicts: [{ kind, text: "fresh reviewer" }, { kind: "other", text: "x" }], setup: ["npm ci"] });
		assert.equal(readsAsProse(anchor, ""), true, anchor);
		assert.equal(readsAsProse(anchor), true, `with this machine's PATH: ${anchor}`);
	}
	assert.equal(renderAnchor({ verdicts: [{ kind: "review", text: "P0/P1 = 0" }] }), "Review verdict: P0/P1 = 0");
});

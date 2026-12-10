import assert from "node:assert/strict";
import { test } from "node:test";
import { load, snapshots, text } from "./harness.ts";

const last = (h: ReturnType<typeof load>) => snapshots(h.branch).at(-1)!.tasks[0] as { check?: Record<string, unknown>; anchor?: string };

async function started(check: Record<string, unknown>) {
	const h = load();
	await h.call({ action: "create", subject: "Port the parser", check });
	await h.call({ action: "update", id: 1, status: "in_progress" });
	return h;
}

test("a pending unbound check is a draft: its commands change freely", async () => {
	const h = load();
	await h.call({ action: "create", subject: "x", check: { commands: ["npm run typecheck"] } });
	const r = await h.call({ action: "update", id: 1, check: { commands: ["npm run check"], new: [0] } });
	assert.equal(r.isError, undefined, text(r));
	assert.doesNotMatch(text(r), /^Error/);
	assert.deepEqual(last(h).check, { commands: ["npm run check"], new: [0] });
	assert.equal(last(h).check?.reanchor, undefined);
	const why = await h.call({ action: "update", id: 1, check: { commands: ["npm test"], reanchor: { why: "x" } } });
	assert.match(text(why), /^Error: #1: check\.reanchor is recorded only when the commands of a locked check change/);
});

test("in progress locks the commands: one recorded re-anchor, then they stay", async () => {
	const h = await started({ commands: ["npm run typecheck"] });
	const bare = await h.call({ action: "update", id: 1, check: { commands: ["npm run check"] } });
	assert.match(text(bare), /^Error: #1 is in progress, so its check's commands "npm run typecheck" are locked\. Change them once, before their first witnessed run, by sending check\.reanchor: \{ why \}/);
	const r = await h.call({ action: "update", id: 1, check: { commands: ["npm run check"], reanchor: { why: "the script is check" } } });
	assert.doesNotMatch(text(r), /^Error/, text(r));
	const reanchor = last(h).check?.reanchor as { from: string[]; at: string; why: string };
	assert.deepEqual(reanchor.from, ["npm run typecheck"]);
	assert.equal(reanchor.why, "the script is check");
	assert.match(reanchor.at, /^\d{4}-\d\d-\d\dT/);
	assert.match(text(r), /#1: its check was re-anchored from "npm run typecheck" to "npm run check" \(the script is check\)\. This was its one re-anchor/);
	assert.match(text(r), /re-anchored at .* from "npm run typecheck": the script is check/, "the block shows the re-anchor");
	const again = await h.call({ action: "update", id: 1, check: { commands: ["npm test"], reanchor: { why: "again" } } });
	assert.match(text(again), /^Error: #1 is in progress and its check was already re-anchored once/);
	assert.deepEqual(last(h).check?.commands, ["npm run check"]);
	const keep = await h.call({ action: "update", id: 1, check: { commands: ["npm run check"], setup: ["npm ci"] } });
	assert.doesNotMatch(text(keep), /^Error/, "setup stays editable, and resending the same commands is no change");
	assert.deepEqual(last(h).check?.reanchor, reanchor, "the re-anchor record stays");
});

test("new[] locks with the commands", async () => {
	const h = await started({ commands: ["npm test", "npm run check"] });
	const r = await h.call({ action: "update", id: 1, check: { new: [0] } });
	assert.match(text(r), /^Error: #1 is in progress, so its check's commands/);
});

test("verdicts may be added after locking; removing one is a gate change the result names", async () => {
	const h = await started({ commands: ["npm test"], verdicts: [{ kind: "review", text: "fresh reviewer" }] });
	const added = await h.call({ action: "update", id: 1, check: { verdicts: [{ kind: "review", text: "fresh reviewer" }, { kind: "visual", text: "screenshot" }] } });
	assert.doesNotMatch(text(added), /^Error|gate change/);
	const removed = await h.call({ action: "update", id: 1, check: { verdicts: [{ kind: "visual", text: "screenshot" }] } });
	assert.doesNotMatch(text(removed), /^Error/);
	assert.match(text(removed), /#1: gate change: verdict review \(fresh reviewer\) removed from its locked check; it no longer gates completion\./);
	const draft = load();
	await draft.call({ action: "create", subject: "x", check: { verdicts: [{ kind: "review", text: "a" }] } });
	const unlocked = await draft.call({ action: "update", id: 1, check: { verdicts: [{ kind: "visual", text: "b" }] } });
	assert.doesNotMatch(text(unlocked), /gate change/, "a draft changes no gate");
});

test("a locked check without commands may gain them once without a re-anchor", async () => {
	const h = await started({ verdicts: [{ kind: "review", text: "fresh reviewer" }] });
	const r = await h.call({ action: "update", id: 1, check: { commands: ["npm test"] } });
	assert.doesNotMatch(text(r), /^Error/, text(r));
	assert.equal(last(h).check?.reanchor, undefined);
	const swap = await h.call({ action: "update", id: 1, check: { commands: ["npm run check"] } });
	assert.match(text(swap), /^Error: #1 is in progress, so its check's commands "npm test" are locked/);
});

test("a legacy anchor locked in progress takes its one re-anchor through check", async () => {
	const h = load();
	await h.call({ action: "create", subject: "x", anchor: "`npm run typecheck`" });
	await h.call({ action: "update", id: 1, status: "in_progress" });
	const r = await h.call({ action: "update", id: 1, check: { commands: ["npm run check"], reanchor: { why: "the repo's script is check" } } });
	assert.doesNotMatch(text(r), /^Error/, text(r));
	assert.equal(last(h).anchor, "`npm run check`");
	assert.deepEqual((last(h).check?.reanchor as { from: string[] }).from, ["npm run typecheck"]);
});

test("a re-anchor to no commands is the one re-anchor: commands cannot come back without a second (R-F001)", async () => {
	const h = await started({ commands: ["npm run typecheck"], verdicts: [{ kind: "review", text: "fresh reviewer" }] });
	const emptied = await h.call({ action: "update", id: 1, check: { commands: [], reanchor: { why: "the review is the check" } } });
	assert.doesNotMatch(text(emptied), /^Error/, text(emptied));
	assert.equal(last(h).check?.commands, undefined);
	assert.deepEqual((last(h).check?.reanchor as { from: string[] }).from, ["npm run typecheck"]);
	const back = await h.call({ action: "update", id: 1, check: { commands: ["npm run check"] } });
	assert.match(text(back), /^Error: #1 is in progress and its check was already re-anchored once/);
	const again = await h.call({ action: "update", id: 1, check: { commands: ["npm run check"], reanchor: { why: "again" } } });
	assert.match(text(again), /^Error: #1 is in progress and its check was already re-anchored once/);
	assert.equal(last(h).check?.commands, undefined, "the commands stay as the re-anchor left them");
});

test("the first check set over a legacy anchor with commands names its text's verdict, which now gates, as a gate change (R-F004)", async () => {
	const h = load();
	await h.call({ action: "create", subject: "x", anchor: "`npm test` and the boss likes it" });
	const r = await h.call({ action: "update", id: 1, check: { setup: ["npm ci"] } });
	assert.doesNotMatch(text(r), /^Error/, text(r));
	assert.match(text(r), /#1: gate change: verdict other \(and the boss likes it\), read from its anchor's text, did not gate completion and now does/);
	const later = await h.call({ action: "update", id: 1, check: { setup: ["npm ci", "npm run build"] } });
	assert.doesNotMatch(text(later), /gate change/, "said once, when it starts to gate");
	const dropped = load();
	await dropped.call({ action: "create", subject: "x", anchor: "`npm test` and the boss likes it" });
	const own = await dropped.call({ action: "update", id: 1, check: { verdicts: [{ kind: "review", text: "fresh reviewer" }] } });
	assert.doesNotMatch(text(own), /gate change/, "a caller that sets verdicts replaces the text's verdict");
	const prose = load();
	await prose.call({ action: "create", subject: "x", anchor: "the boss likes it" });
	const already = await prose.call({ action: "update", id: 1, check: { setup: ["npm ci"] } });
	assert.doesNotMatch(text(already), /gate change/, "a verdict-only legacy anchor already gated on its text");
	const recorded = load();
	await recorded.call({ action: "create", subject: "x", anchor: "`npm test` and the boss likes it" });
	const first = await recorded.call({ action: "update", id: 1, verdict: { index: 0, who: "boss", result: "pass" } });
	assert.match(text(first), /#1: gate change: verdict other \(and the boss likes it\), read from its anchor's text/, "a first recorded verdict gains the check the same way");
});

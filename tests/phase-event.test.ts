import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Compile } from "typebox/compile";
import { load, snapshots } from "./harness.ts";

// Phases on `todo:changed` (spec 2026-12-10-todo-anchor, Interfaces item 4): each event carries `phases: Record<uid, Phase>` for the
// tasks it touched, so the close guard, sb's train wake and the widget need not derive them. The payload is open for extension.

type Changed = { v: number; sessionId: string; tasks: Array<{ uid?: string }>; phases: Record<string, string> };
const changed = (h: ReturnType<typeof load>) => h.events("todo:changed") as Changed[];
const uids = (h: ReturnType<typeof load>) => snapshots(h.branch).at(-1)!.tasks.map((t) => t.uid as string);

test("todo:changed carries the phase of each task the call touched, by uid", async () => {
	const h = load();
	await h.call({ action: "create", tasks: [{ subject: "Plan" }, { subject: "Port", check: { commands: ["npm test"], new: [0] } }] });
	const [plan, port] = uids(h);
	assert.deepEqual(changed(h).at(-1)!.phases, { [plan]: "none", [port]: "draft" });
	await h.call({ action: "update", id: 2, status: "in_progress" });
	assert.deepEqual(changed(h).at(-1)!.phases, { [port]: "locked" }, "only the touched task, its new command not yet seen failing");
	await h.call({ action: "create", subject: "Gate", check: { runner: "sb", result: "metadata.sb.result" } });
	const gate = uids(h)[2];
	await h.call({ action: "update", id: 3, status: "in_progress", metadata: { sb: { result: { outcome: "passed", at: "2026-12-10T10:00:00.000Z" } } } });
	assert.deepEqual(changed(h).at(-1)!.phases, { [gate]: "shown" }, "sb's train wake sees the shown phase of a step still open");
	await h.call({ action: "clear" });
	assert.deepEqual(changed(h).at(-1)!.phases, {}, "a clear leaves no task to name");
});

test("a restored list's event carries the phase of every task", async () => {
	const tasks = [
		{ id: 1, uid: "t_aaaaaaaaaa", subject: "Checked", status: "in_progress", check: { verdicts: [{ kind: "review", text: "fresh" }] }, anchor: "Review verdict: fresh" },
		{ id: 2, uid: "t_bbbbbbbbbb", subject: "Plain", status: "pending" },
		{ id: 3, subject: "Legacy, no uid", status: "pending", anchor: "`npm test`" },
	];
	const h = load({ branch: [{ type: "custom", customType: "todo/v1", data: { v: 1, tasks, nextId: 4 } }] });
	await h.fire("session_start");
	assert.deepEqual(changed(h).at(-1)!.phases, { t_aaaaaaaaaa: "armed", t_bbbbbbbbbb: "none" });
});

test("the todo:changed payload is open: the schema takes phases and keys it does not know", () => {
	const schema = JSON.parse(readFileSync(new URL("../schema/todo-v1.schema.json", import.meta.url), "utf8"));
	const check = Compile({ ...schema, $ref: "#/$defs/changedEvent" } as never);
	const payload = { v: 1, sessionId: "s", tasks: [], phases: { t_aaaaaaaaaa: "shown" }, waits: { anything: true } };
	assert.equal(check.Check(payload), true);
	assert.equal(check.Check({ ...payload, phases: { t_aaaaaaaaaa: "done" } }), false, "a phase is one of the five");
	assert.match(JSON.stringify(schema.$defs.changedEvent), /ignore/i, "the schema says readers ignore unknown keys");
});

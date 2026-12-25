import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { registerTodosCommand } from "../src/todo.ts";
import type { DisplayDetails } from "../src/tool/types.ts";
import { renderTodoResult } from "../src/view/format.ts";
import { load, text, type Harness } from "./harness.ts";

const HIDDEN = (n: number) => `${n} completed not shown: status "completed" lists them, includeDeleted: true lists everything`;
const theme = { fg: (_: string, s: string) => s, bold: (s: string) => s, strikethrough: (s: string) => s } as unknown as Theme;
const cardOf = (r: unknown) => renderTodoResult(r as Parameters<typeof renderTodoResult>[0], theme).render(180).map(l => l.trimEnd()).join("\n");
const shown = async (h: Harness, params: Record<string, unknown> = {}) => {
	const r = await h.call({ action: "list", ...params });
	return { text: text(r), card: cardOf(r), rows: ((r.details as DisplayDetails).rows ?? []).map(row => row.id) };
};

async function mixed() {
	const h = load();
	await h.call({ action: "create", tasks: [{ subject: "open" }, { subject: "done" }, { subject: "gone" }, { subject: "started" }] });
	await h.call({ action: "update", id: 2, status: "completed" });
	await h.call({ action: "delete", id: 3 });
	await h.call({ action: "update", id: 4, status: "in_progress" });
	return h;
}

test("list shows open todos and only counts the completed ones, in the text and on the card", async () => {
	const h = await mixed(), r = await shown(h);
	assert.deepEqual(r.rows, [1, 4]);
	assert.doesNotMatch(r.text, /done|gone|closed:/);
	assert.ok(r.text.endsWith(HIDDEN(1)), r.text);
	assert.match(r.card, /#4 started \S+\n\+1 completed$/);
	assert.doesNotMatch((await shown(h, { includeDeleted: true })).card, /\+\d/);
});

test("a card kept from before this version, with the whole list in it, still shows its completed todos", () => {
	const tasks = [{ id: 1, subject: "done", status: "completed" }, { id: 2, subject: "gone", status: "deleted" }, { id: 3, subject: "open", status: "pending" }];
	const card = cardOf({ content: [], details: { action: "list", params: { action: "list" }, tasks, nextId: 4 } });
	assert.match(card, /#1 done/);
	assert.match(card, /#3 open/);
	assert.doesNotMatch(card, /gone|\+\d/);
});

test("completed todos come when asked for, and everything with includeDeleted", async () => {
	const h = await mixed();
	const completed = await shown(h, { status: "completed" });
	assert.deepEqual(completed.rows, [2]);
	assert.doesNotMatch(completed.text, /not shown/);
	const all = await shown(h, { includeDeleted: true });
	assert.deepEqual(all.rows, [1, 2, 3, 4]);
	assert.doesNotMatch(all.text, /not shown/);
	const pending = await shown(h, { status: "pending" });
	assert.deepEqual(pending.rows, [1]);
	assert.doesNotMatch(pending.text, /not shown/, "a filter says itself what it leaves out");
});

test("a list with only completed todos says so instead of looking empty; an empty one stays empty", async () => {
	const h = load();
	assert.equal((await shown(h)).text, "No tasks");
	await h.call({ action: "create", tasks: [{ subject: "a" }, { subject: "b" }] });
	for (const id of [1, 2]) await h.call({ action: "update", id, status: "completed" });
	const r = await shown(h);
	assert.equal(r.text, `No open tasks\n${HIDDEN(2)}`);
	assert.deepEqual(r.rows, []);
});

test("/todos shows the open plan and the number of completed todos; /todos all lists them", async () => {
	const h = await mixed();
	const said = async (args: string) => {
		let command!: (args: string, ctx: ExtensionCommandContext) => Promise<void>, notice = "";
		registerTodosCommand({ registerCommand: (_: string, c: { handler: typeof command }) => { command = c.handler; } } as unknown as ExtensionAPI);
		const theme = { fg: (_: string, s: string) => s, strikethrough: (s: string) => s };
		await command(args, { ...h.ctx, hasUI: true, ui: { theme, notify: (s: string) => { notice = s; } } } as unknown as ExtensionCommandContext);
		return notice;
	};
	const short = await said("");
	assert.match(short, /open/);
	assert.doesNotMatch(short, /done/);
	assert.match(short, /1 · \/todos all$/);
	assert.match(await said("all"), /done/);
});

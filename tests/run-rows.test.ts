import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Spacer, Text, TuiAltScreen } from "@earendil-works/pi-tui";
import { setActiveRenderSession } from "../src/todo.ts";
import { getActiveRenderSession, replaceState } from "../src/state/store.ts";
import { TodoOverlay } from "../src/todo-overlay.ts";
import { type Probe, type RunRow, runLine, runState } from "../src/view/live-runs.ts";
import { load } from "./harness.ts";

// Pi's fullscreen chat layout is internal (not in the package exports); load it by path like Pi does.
const { createChatViewport } = (await import(
	new URL("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/chat-viewport.js", import.meta.url).href
)) as { createChatViewport: (o: Record<string, Component>) => { root: Component } };

const plain = { fg: (_c: string, s: string) => s, strikethrough: (s: string) => s } as Theme;
/** Colors like a real theme, so a row is several ANSI segments. */
const ansi = { fg: (c: string, s: string) => `\x1b[38;5;${c === "warning" ? 179 : c === "mdLink" ? 111 : 242}m${s}\x1b[39m`, strikethrough: (s: string) => s } as Theme;
const worker = (extra: Partial<RunRow> = {}): RunRow => ({
	id: "w1", name: "deep-worker", model: "gpt-6.2-astra", agent: "worker", startedAt: Date.now() - 5000, phase: { kind: "active" }, ...extra,
});

async function mount(opts: { mode?: string; tui?: object; bound?: boolean; tasks?: number; expanded?: boolean; rows?: () => RunRow[]; theme?: Theme }) {
	const theme = opts.theme ?? plain;
	const probes: Probe[] = [];
	const overlay = new TodoOverlay((p) => {
		probes.push(p.claim ? { claim: { ...p.claim, ids: [...p.claim.ids] } } : {});
		p.rows = { version: 1, rows: (opts.rows ?? (() => [worker()]))() };
	});
	const n = opts.tasks ?? 3;
	const tasks = Array.from({ length: n }, (_, i) => ({
		id: i + 1, subject: `task ${i + 1}`, status: "in_progress",
		...(opts.bound !== false && i === n - 1 ? { metadata: { herdr: { runs: [{ id: "w1", name: "deep-worker" }] } } } : {}),
	}));
	const h = load({ branch: [{ type: "custom", customType: "todo/v1", data: { v: 1, tasks, nextId: n + 1 } }] });
	await h.fire("session_start");
	setActiveRenderSession(h.sessionId);
	let widget!: Component;
	const redraws: boolean[] = [];
	const tui = opts.tui ?? { ...(opts.mode ? { mode: opts.mode } : {}), requestRender: (force?: boolean) => redraws.push(!!force) };
	overlay.setUICtx({
		theme,
		setWidget: (_k: string, f?: (tui: object, t: Theme) => Component) => { if (f) widget = f(tui, theme); },
		getToolsExpanded: () => opts.expanded ?? true,
	} as unknown as ExtensionUIContext);
	overlay.update();
	const claims = () => probes.filter((p) => p.claim).map((p) => p.claim!.ids);
	return { overlay, widget, probes, claims, redraws };
}

/** Pi's fullscreen TUI on a fake terminal, laid out by Pi's own chat viewport. */
function fullscreen() {
	const size = { columns: 80, rows: 40 };
	const terminal = {
		start() {}, stop() {}, async drainInput() {}, write() {}, moveBy() {}, hideCursor() {}, showCursor() {},
		clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
		get columns() { return size.columns; }, get rows() { return size.rows; }, get kittyProtocolActive() { return false; },
	};
	const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
	const above = new Container();
	const lines = (k: number, s: string) => new Text(Array.from({ length: k }, (_, i) => `${s} ${i}`).join("\n"), 0, 0);
	const mountWidget = (widget: Component) => {
		above.addChild(new Spacer(1));
		above.addChild(widget);
		const { root } = createChatViewport({
			document: lines(60, "transcript"), pendingMessages: new Container(), status: new Container(),
			widgetsAbove: above, editor: lines(3, "editor"), widgetsBelow: new Container(), footer: lines(2, "footer"),
		});
		tui.setLayoutRoot(root);
		tui.start();
	};
	// One painted frame, then the microtask that reads it.
	const frame = async (rows: number) => {
		size.rows = rows;
		tui.renderNow();
		await new Promise((r) => setImmediate(r));
		return tui.getScreenLines();
	};
	return { tui, mountWidget, frame };
}

test("fullscreen: a run row clipped by the layout is never claimed", async (ctx) => {
	const pi = fullscreen();
	ctx.after(() => pi.tui.stop());
	const m = await mount({ tui: pi.tui, tasks: 18 });
	pi.mountWidget(m.widget);
	for (let i = 0; i < 3; i++) {
		const short = await pi.frame(20);
		assert.ok(!short.some((l) => l.includes("deep-worker")), "short window clips the run row");
	}
	assert.deepEqual(m.claims().filter((ids) => ids.length), []);
	m.overlay.dispose();
});

test("fullscreen: a run row on the painted screen is claimed, and released once the layout clips it", async (ctx) => {
	const pi = fullscreen();
	ctx.after(() => pi.tui.stop());
	const m = await mount({ tui: pi.tui, tasks: 18 });
	pi.mountWidget(m.widget);
	const tall = await pi.frame(40);
	assert.ok(tall.some((l) => l.includes("deep-worker")), "tall window shows the run");
	assert.deepEqual(m.claims().at(-1), ["w1"]);
	await pi.frame(40);
	assert.deepEqual(m.claims().at(-1), ["w1"], "each painted frame renews the claim");
	const short = await pi.frame(20);
	assert.ok(!short.some((l) => l.includes("deep-worker")));
	assert.deepEqual(m.claims().at(-1), [], "the frame that clipped the row releases it");
	await pi.frame(40);
	assert.deepEqual(m.claims().at(-1), ["w1"]);
	m.overlay.dispose();
	assert.deepEqual(m.claims().at(-1), []);
});

test("fullscreen: a popup over the run row releases the claim; one elsewhere keeps it", async (ctx) => {
	const pi = fullscreen();
	ctx.after(() => pi.tui.stop());
	const m = await mount({ tui: pi.tui, tasks: 3 });
	pi.mountWidget(m.widget);
	const tall = await pi.frame(40);
	const row = tall.findIndex((l) => l.includes("deep-worker"));
	assert.ok(row > 0);
	assert.deepEqual(m.claims().at(-1), ["w1"]);
	const elsewhere = pi.tui.showOverlay(new Text("NOTE", 0, 0), { row: 0, col: 0, width: 10, nonCapturing: true });
	await pi.frame(40);
	assert.deepEqual(m.claims().at(-1), ["w1"], "a popup that misses the row leaves the claim");
	elsewhere.hide();
	const over = pi.tui.showOverlay(new Text("POPUP OVER THE NAME", 0, 0), { row, col: 4, width: 22, nonCapturing: true });
	const covered = await pi.frame(40);
	assert.ok(!covered[row].includes("deep-worker"), "the popup hides the name");
	assert.deepEqual(m.claims().at(-1), [], "a covered row is not on screen");
	over.hide();
	await pi.frame(40);
	assert.deepEqual(m.claims().at(-1), ["w1"]);
	m.overlay.dispose();
});

test("fullscreen without getScreenLines gives no evidence, so nothing is claimed", async () => {
	const m = await mount({ mode: "fullscreen" });
	m.widget.render(80);
	await new Promise((r) => setImmediate(r));
	m.widget.render(80);
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(m.claims(), []);
	m.overlay.dispose();
});

test("idle child: renew the host's three-second lease without repainting the clock every second", async (ctx) => {
	ctx.mock.timers.enable({ apis: ["Date", "setInterval"], now: 10_000 });
	const row = worker();
	const m = await mount({ mode: "regular", rows: () => [row] });
	ctx.after(() => m.overlay.dispose());
	m.widget.render(100);
	m.widget.render(100);
	assert.deepEqual(m.claims(), [[row.id]]);
	for (let second = 1; second <= 10; second++) {
		const before = m.claims().length;
		ctx.mock.timers.tick(1000);
		if (m.redraws.length) m.widget.render(100);
		assert.ok(m.claims().length > before);
		assert.deepEqual(m.claims().at(-1), [row.id]);
		assert.equal(m.redraws.length, second === 10 ? 1 : 0);
	}
	assert.match(m.widget.render(100).join("\n"), /15s/);
});

test("a changed child, cancellation or disappearance redraws on the next probe, not the ten-second tick", async (ctx) => {
	ctx.mock.timers.enable({ apis: ["Date", "setInterval"], now: 10_000 });
	const row = worker(), rows = [row];
	const m = await mount({ mode: "regular", rows: () => rows });
	ctx.after(() => m.overlay.dispose());
	m.widget.render(100);
	m.widget.render(100);
	row.phase.kind = "blocked";
	ctx.mock.timers.tick(1000);
	assert.equal(m.redraws.length, 1);
	assert.match(m.widget.render(100).join("\n"), /\? .*deep-worker/);
	ctx.mock.timers.tick(1000);
	assert.equal(m.redraws.length, 1);
	row.cancel = "requested";
	ctx.mock.timers.tick(1000);
	assert.equal(m.redraws.length, 2);
	m.widget.render(100);
	rows.pop();
	ctx.mock.timers.tick(1000);
	assert.equal(m.redraws.length, 3);
	assert.doesNotMatch(m.widget.render(100).join("\n"), /deep-worker/);
	assert.deepEqual(m.claims().at(-1), []);
	ctx.mock.timers.tick(10_000);
	assert.equal(m.redraws.length, 3, "the last row stopped the timer");
});

test("fullscreen lease renewal still checks for an obscured row between clock frames", async ctx => {
	ctx.mock.timers.enable({ apis: ["Date", "setInterval"], now: 10_000 });
	const row = worker();
	let screen: readonly string[] = [], redraws = 0;
	const tui = { mode: "fullscreen", getScreenLines: () => screen, requestRender: () => redraws++ };
	const m = await mount({ tui, rows: () => [row] });
	ctx.after(() => m.overlay.dispose());
	screen = m.widget.render(100);
	await Promise.resolve();
	assert.deepEqual(m.claims(), [[row.id]]);
	ctx.mock.timers.tick(1000);
	await Promise.resolve();
	assert.deepEqual(m.claims(), [[row.id], [row.id]]);
	assert.equal(redraws, 1, "only the original change of claim requested a frame");
	screen = [];
	ctx.mock.timers.tick(1000);
	await Promise.resolve();
	assert.deepEqual(m.claims().at(-1), []);
	assert.equal(redraws, 2, "release asks the host to show the row again");
});

test("the tick compares the wait actually painted, even if it expired while drawing the frame", async ctx => {
	ctx.mock.timers.enable({ apis: ["Date", "setInterval"], now: 10_000 });
	const row = worker();
	const theme = { ...plain, fg: (_color: string, text: string) => {
		if (text === "⏸") ctx.mock.timers.tick(2);
		return text;
	} } as Theme;
	const m = await mount({ rows: () => [row], theme });
	ctx.after(() => m.overlay.dispose());
	replaceState(getActiveRenderSession(), { nextId: 2, tasks: [{
		id: 1, status: "in_progress", subject: "waiting", metadata: { until: new Date(10_001).toISOString() },
	}] });
	assert.match(m.widget.render(100).join("\n"), /⏸/);
	ctx.mock.timers.tick(1000);
	assert.equal(m.redraws.length, 1);
	assert.doesNotMatch(m.widget.render(100).join("\n"), /⏸/);
});

test("inline (regular) mode claims a run drawn on two frames", async () => {
	const m = await mount({ mode: "regular" });
	m.widget.render(80);
	m.widget.render(80);
	assert.deepEqual(m.claims(), [["w1"]]);
	m.overlay.dispose();
});

test("a host without a mode gives no visibility evidence, so nothing is claimed", async () => {
	const m = await mount({});
	m.widget.render(80);
	m.widget.render(80);
	assert.deepEqual(m.claims(), []);
	m.overlay.dispose();
});

test("collapse releases the claim before it asks for the redraw", async () => {
	const m = await mount({ mode: "regular" });
	m.overlay.cycleView(); // focus → full; the next press collapses
	m.widget.render(80);
	m.widget.render(80);
	const before = m.claims().length;
	m.redraws.length = 0;
	let releasedFirst = false;
	const orig = m.redraws.push.bind(m.redraws);
	m.redraws.push = (...v: boolean[]) => { releasedFirst = m.claims().length > before && m.claims().at(-1)!.length === 0; return orig(...v); };
	m.overlay.cycleView();
	assert.ok(releasedFirst, "release sent before requestRender(true)");
	const sent = m.probes.length;
	m.widget.render(80);
	assert.ok(m.probes.slice(sent).every((p) => !p.claim), "a collapsed frame only counts runs: it sends no claim or release");
	m.overlay.dispose();
});

test("no runs at all: the widget never sends a claim or a release", async () => {
	const m = await mount({ mode: "regular", rows: () => [] });
	m.widget.render(80);
	m.widget.render(80);
	m.overlay.dispose();
	assert.deepEqual(m.claims(), []);
});

test("fullscreen: an Other workers row the layout clips stays unclaimed; once painted it is claimed", async (ctx) => {
	const pi = fullscreen();
	ctx.after(() => pi.tui.stop());
	const m = await mount({ tui: pi.tui, tasks: 18, bound: false });
	pi.mountWidget(m.widget);
	const short = await pi.frame(20);
	assert.ok(!short.some((l) => l.includes("deep-worker")), "short window clips the group");
	assert.deepEqual(m.claims().filter((ids) => ids.length), []);
	const tall = await pi.frame(40);
	assert.ok(tall.some((l) => l.includes("Other workers")) && tall.some((l) => l.includes("deep-worker")));
	assert.deepEqual(m.claims().at(-1), ["w1"]);
	await pi.frame(20);
	assert.deepEqual(m.claims().at(-1), [], "clipped again: released to the host box");
	m.overlay.dispose();
});

test("a release goes out only when an old claim exists", async () => {
	let rows = [worker()];
	const m = await mount({ mode: "regular", rows: () => rows });
	m.widget.render(80);
	m.widget.render(80);
	rows = [];
	m.widget.render(80);
	m.widget.render(80);
	m.widget.render(80);
	assert.deepEqual(m.claims(), [["w1"], []]);
	m.overlay.dispose();
	assert.deepEqual(m.claims(), [["w1"], []], "dispose after a release sends nothing");
});

for (const [cancel, en, zh] of [["requested", "cancelling", "取消中"], ["unconfirmed", "cancel unconfirmed", "取消未確認"]] as const) {
	test(`cancel ${cancel} leads the run line in en and zh-TW`, (ctx) => {
		const old = process.env.LC_ALL;
		ctx.after(() => { if (old === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = old; });
		const row = worker({ cancel, phase: { kind: "active", label: "thread_wait" }, startedAt: 0 });
		process.env.LC_ALL = "C";
		assert.equal(runLine(row, 42_000), `deep-worker · astra · ${en} 42s`);
		process.env.LC_ALL = "zh_TW.UTF-8";
		assert.equal(runLine(row, 42_000), `deep-worker · astra · ${zh} 42s`);
	});
}

// Maestro's projectLifecycle kinds: Herdr "working" → active, "blocked" (a dialog or question in the pane) → blocked,
// "done"/"idle" after work (turn ended, persistent specialist between tasks) → waiting.
for (const [kind, state, en, zh] of [
	["active", "running", "deep-worker · astra · running 3m", "deep-worker · astra · 執行中 3m"],
	["running", "running", "deep-worker · astra · running 3m", "deep-worker · astra · 執行中 3m"],
	["starting", "running", "deep-worker · astra · starting 3m", "deep-worker · astra · 啟動中 3m"],
	["waiting", "idle", "◇ deep-worker · astra · idle 3m", "◇ deep-worker · astra · 閒置 3m"],
	["blocked", "waiting", "? deep-worker · astra · waiting 3m", "? deep-worker · astra · 等待回覆 3m"],
	["warping", undefined, "deep-worker · astra · warping 3m", "deep-worker · astra · warping 3m"],
] as const) {
	test(`lifecycle kind ${kind} maps to ${state ?? "today's row"} in en and zh-TW`, (ctx) => {
		const old = process.env.LC_ALL;
		ctx.after(() => { if (old === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = old; });
		const row = worker({ phase: { kind }, startedAt: 0 });
		assert.equal(runState(row), state);
		process.env.LC_ALL = "C";
		assert.equal(runLine(row, 180_000), en);
		process.env.LC_ALL = "zh_TW.UTF-8";
		assert.equal(runLine(row, 180_000), zh);
	});
}

test("a pending cancel outranks idle: no idle mark, the cancel word leads", () => {
	const row = worker({ cancel: "requested", phase: { kind: "waiting" }, startedAt: 0 });
	assert.equal(runState(row), undefined);
	assert.equal(runLine(row, 42_000), "deep-worker · astra · cancelling 42s");
});

for (const kind of ["waiting", "blocked"]) {
	test(`fullscreen: a colored ${kind} run row with its zh-TW status word is claimed by its exact painted line`, async (ctx) => {
		const old = process.env.LC_ALL;
		ctx.after(() => { if (old === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = old; });
		process.env.LC_ALL = "zh_TW.UTF-8";
		const pi = fullscreen();
		ctx.after(() => pi.tui.stop());
		const m = await mount({ tui: pi.tui, tasks: 3, rows: () => [worker({ phase: { kind } })], theme: ansi });
		pi.mountWidget(m.widget);
		const screen = await pi.frame(40);
		assert.ok(screen.some((l) => stripVTControlCharacters(l).includes(kind === "waiting" ? "◇ deep-worker" : "? deep-worker")));
		assert.deepEqual(m.claims().at(-1), ["w1"]);
		m.overlay.dispose();
	});
}

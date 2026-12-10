import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { prepareAppend } from "../src/ledger/import-snapshot.ts";
import { isSnapshotV1 } from "../src/ledger/schema.ts";
import { replayFromBranch } from "../src/state/replay.ts";
import { type Harness, load, snapshots, text, type ToolResult } from "./harness.ts";

const RELEASE = `
flow: release-pin-install
rev: 1
summary: 發一個 pi 套件，在 basic 釘版，閒時安裝，等 sb server 升級，重載各 main，通知 integ
auth: required                      # 展開時必須引用老闆的授權原話
key: "{{pkg}}@{{version}}"
params:
  pkg:     { doc: 套件名, pattern: "^pi-[a-z0-9-]+$" }
  version: { doc: 新版本, pattern: "^[0-9]+\\\\.[0-9]+\\\\.[0-9]+$" }
  panes:   { doc: 要重載的 main pane, pattern: "^[a-z0-9:]+( [a-z0-9:]+)*$" }
  root:    { doc: 腳本所在的 checkout, pattern: "[~A-Za-z0-9._/-]+", default: "~/projects/weihung-agent-root" }
steps:
  - id: release
    subject: 發布 {{pkg}} {{version}}
    do: 照 publishing-pi-extensions 的 New release：查 tag 與 npm、改版號、打 tag、等 Publish 綠燈。
    anchor: '\`test "$(npm view {{pkg}} version)" = {{version}}\`'
  - id: pin
    after: [release]
    subject: 在 weihung-basic-agent 釘 {{pkg}}@{{version}}
    do: 從 origin/main 開 worktree，改 pins，跑 tests/pi_packages.py，push。
    anchor: '\`git -C ~/projects/weihung-basic-agent show origin/main:scripts/pi_root/pins.py | grep -qF "npm:{{pkg}}@{{version}}"\`'
  - id: install
    after: [pin]
    subject: 沒有 train 在跑時安裝
    run: "{{root}}/scripts/flows/install-when-idle.sh"
    monitor: true
    waits: 沒有進行中的 train
    anchor: '\`grep -qF "npm:{{pkg}}@{{version}}" ~/.pi/agent/settings.json\`'
  - id: server
    after: [install]
    subject: 等 sb server 換上新版
    run: "{{root}}/scripts/flows/wait-server-upgrade.sh"
    monitor: true
    waits: sb server 升級
    anchor: '\`{{root}}/scripts/flows/wait-server-upgrade.sh\`'
  - id: reload
    after: [server]
    subject: 對閒置的 main 下 /reload（本分頁最後）
    run: "{{root}}/scripts/flows/reload-when-idle.sh {{panes}}"
    monitor: true
    waits: 各 main 閒置
    anchor: '\`{{root}}/scripts/flows/reload-when-idle.sh\`'
  - id: resume
    after: [reload]
    subject: 通知 integ 恢復發車
    anchor: integ 回覆已恢復發車
`;

const PARAMS = { pkg: "pi-todo-ledger", version: "0.11.0", panes: "w1:p1 w1:p2" };
const AUTH = "你這邊的發版我都先授權";

/** A small template; `steps` replaces its step list. */
function tiny(steps: string, head = "flow: tiny\nrev: 2\nsummary: two steps\nkey: \"{{name}}\"\nparams:\n  name: {}\n"): string {
	return `${head}steps:\n${steps}`;
}

const TINY_STEPS = "  - id: a\n    subject: first {{name}}\n    anchor: a done\n  - id: b\n    after: [a]\n    subject: second\n    anchor: b done\n";

let root: string;
let agentDir: string;
let repo: string;
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "flow-test-"));
	agentDir = join(root, "agent");
	repo = join(root, "repo");
	mkdirSync(join(agentDir, "flows"), { recursive: true });
	mkdirSync(join(repo, ".git"), { recursive: true });
	mkdirSync(join(repo, "src"), { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

after(() => {
	if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
});

function userFlow(name: string, body: string): string {
	const file = join(agentDir, "flows", name);
	writeFileSync(file, body);
	return file;
}

function projectFlow(name: string, body: string): string {
	mkdirSync(join(repo, ".pi", "flows"), { recursive: true });
	const file = join(repo, ".pi", "flows", name);
	writeFileSync(file, body);
	return file;
}

type Trust = { isProjectTrusted?: () => boolean };

/** A session pi trusts, in `cwd` (the repository's src directory by default). */
function session(cwd = join(repo, "src")): Harness {
	const h = load({ cwd });
	(h.ctx as unknown as Trust).isProjectTrusted = () => true;
	return h;
}

/** A trusted session in a subdirectory of the repository, with three tasks. */
async function withThree(): Promise<Harness> {
	const h = session();
	await h.call({ action: "create", tasks: [{ subject: "one" }, { subject: "two" }, { subject: "three" }] });
	return h;
}

type Snap = ReturnType<typeof snapshots>[number];
const last = (h: Harness): Snap => snapshots(h.branch).at(-1)!;

/** The call is refused with `pattern`, and the list gains no snapshot and no event. */
async function refused(h: Harness, args: Record<string, unknown>, pattern: RegExp): Promise<ToolResult> {
	const entries = snapshots(h.branch).length;
	const events = h.events("todo:changed").length;
	const result = await h.callTool("flow", args);
	assert.equal(result.isError, true, text(result));
	assert.match(text(result), pattern);
	assert.equal(snapshots(h.branch).length, entries, "a refusal writes no snapshot");
	assert.equal(h.events("todo:changed").length, events, "a refusal emits no event");
	return result;
}

test("expanding on a list of 3 appends #4–#9 chained, with fresh uids and params filled", async () => {
	userFlow("release-pin-install.yaml", RELEASE);
	const h = await withThree();
	const before = last(h);
	const result = await h.callTool("flow", { name: "release-pin-install", params: PARAMS, auth: AUTH });
	assert.equal(result.isError, undefined, text(result));
	assert.match(text(result), /appended #4–#9/);
	const snap = last(h);
	assert.equal(snapshots(h.branch).length, 2, "one write");
	assert.ok(isSnapshotV1(snap));
	assert.equal(snap.nextId, 10);
	assert.deepEqual(snap.tasks.slice(0, 3), before.tasks, "existing tasks unchanged");
	const added = snap.tasks.slice(3);
	assert.deepEqual(added.map((t) => t.id), [4, 5, 6, 7, 8, 9]);
	assert.deepEqual(added.map((t) => t.blockedBy), [undefined, [4], [5], [6], [7], [8]]);
	assert.ok(added.every((t) => t.status === "pending"));
	const uids = snap.tasks.map((t) => t.uid as string);
	assert.equal(new Set(uids).size, 9, "every uid is fresh");
	for (const uid of uids) assert.match(uid, /^t_[a-z2-7]{10}$/);
	assert.equal(added[0]!.subject, "發布 pi-todo-ledger 0.11.0");
	assert.equal(added[0]!.anchor, '`test "$(npm view pi-todo-ledger version)" = 0.11.0`');
	assert.equal(
		added[4]!.description,
		"Run under MonitorCreate: ~/projects/weihung-agent-root/scripts/flows/reload-when-idle.sh w1:p1 w1:p2\nWaits on: 各 main 閒置 (set waitsOn when the wait starts)",
	);
	assert.equal(added[5]!.description, undefined);
	const json = JSON.stringify(added);
	assert.doesNotMatch(json, /\{\{/, "every placeholder filled");
	assert.deepEqual(added.map((t) => t.metadata), ["release", "pin", "install", "server", "reload", "resume"].map((step) => ({
		flow: { name: "release-pin-install", rev: 1, step, key: "pi-todo-ledger@0.11.0", auth: AUTH },
	})));
	assert.equal(h.events("todo:changed").length, 2);
	// Replay restores the appended list from the snapshot.
	assert.equal(replayFromBranch(h.ctx as never).tasks.length, 9);
});

test("flow append refuses a runner result outside its namespace", () => {
	const check = { runner: "sb", result: "metadata.mine.result" };
	assert.throws(() => prepareAppend({ tasks: [], nextId: 1 }, [{ subject: "Runner step", check }]), /metadata\.sb/);
});

test("a registered guard sees one import-kind create of the appended list", async () => {
	userFlow("release-pin-install.yaml", RELEASE);
	const changes: Array<Record<string, unknown>> = [];
	const h = await withThree();
	h.emit("todo:guard", { v: 1, id: "spy", imports: true, check: (change: Record<string, unknown>) => void changes.push(change) });
	await h.callTool("flow", { name: "release-pin-install", params: PARAMS, auth: AUTH });
	assert.equal(changes.length, 1);
	const change = changes[0] as { op: string; params: Record<string, unknown>; before: unknown[]; after: Array<{ id: number }> };
	assert.equal(change.op, "create");
	assert.equal(change.params.action, "import");
	assert.equal(change.params.flow, "release-pin-install");
	assert.equal(change.params.key, "pi-todo-ledger@0.11.0");
	assert.deepEqual(change.params.params, { ...PARAMS, root: "~/projects/weihung-agent-root" });
	assert.equal(change.params.auth, AUTH);
	assert.equal(change.before.length, 3);
	assert.deepEqual(change.after.map((t) => t.id), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test("a guard that does not accept imports refuses the append, and nothing is written", async () => {
	userFlow("release-pin-install.yaml", RELEASE);
	const h = await withThree();
	h.emit("todo:guard", { v: 1, id: "strict", check: () => undefined });
	await refused(h, { name: "release-pin-install", params: PARAMS, auth: AUTH }, /guard strict refused: guard does not accept imports/);
	assert.equal(last(h).tasks.length, 3);
});

test("namespace validators judge only the appended tasks", async () => {
	userFlow("tiny.yaml", tiny(TINY_STEPS));
	const h = session(repo);
	await h.call({ action: "create", subject: "old", metadata: { x: 1 } });
	h.emit("todo:namespace", { v: 1, ns: "x", validate: () => "no x" });
	h.emit("todo:namespace", { v: 1, ns: "flow", validate: () => "replaced" });
	const result = await h.callTool("flow", { name: "tiny", params: { name: "n1" } });
	assert.equal(result.isError, undefined, text(result));
	assert.equal(last(h).tasks.length, 3);
});

test("dryRun returns the todos and writes nothing", async () => {
	userFlow("release-pin-install.yaml", RELEASE);
	const h = await withThree();
	const entries = snapshots(h.branch).length;
	const result = await h.callTool("flow", { name: "release-pin-install", params: PARAMS, auth: AUTH, dryRun: true });
	assert.equal(result.isError, undefined, text(result));
	assert.match(text(result), /^Dry run, nothing written: flow release-pin-install rev 1, key pi-todo-ledger@0.11.0 would append #4–#9/);
	assert.match(text(result), /#9 通知 integ 恢復發車\n {2}blockedBy: #8\n {2}anchor: integ 回覆已恢復發車/);
	const details = result.details as { dryRun: boolean; tasks: Array<{ id: number }> };
	assert.equal(details.dryRun, true);
	assert.deepEqual(details.tasks.map((t) => t.id), [4, 5, 6, 7, 8, 9]);
	assert.equal(snapshots(h.branch).length, entries);
	assert.equal(last(h).tasks.length, 3);
	// A dry run does not count as an open expansion.
	const real = await h.callTool("flow", { name: "release-pin-install", params: PARAMS, auth: AUTH });
	assert.equal(real.isError, undefined, text(real));
});

test("without a name, flow lists the templates and their params", async () => {
	userFlow("release-pin-install.yaml", RELEASE);
	projectFlow("tiny.yaml", tiny(TINY_STEPS));
	userFlow("broken.yaml", "flow: [");
	const h = session();
	const result = await h.callTool("flow", {});
	assert.equal(result.isError, undefined);
	const out = text(result);
	assert.match(out, /release-pin-install rev 1 \(auth required\): 發一個 pi 套件/);
	assert.match(out, /param pkg: required, pattern \^pi-\[a-z0-9-\]\+\$ — 套件名/);
	assert.match(out, /param root: default "~\/projects\/weihung-agent-root"/);
	assert.match(out, /steps: release → pin → install → server → reload → resume/);
	assert.match(out, /tiny rev 2: two steps/);
	assert.match(out, /param name: required, pattern \[A-Za-z0-9\._@\/\+-\]\+/);
	assert.match(out, /Not valid templates:\n {2}.*broken\.yaml \(broken\): YAML/);
	const details = result.details as { templates: Array<{ name: string }> };
	assert.deepEqual(details.templates.map((t) => t.name), ["release-pin-install", "tiny"]);
	await refused(h, { dryRun: true }, /need a name/);
});

test("an approve step asks first: its subject is marked and its anchor is the approval", async () => {
	userFlow("deploy.yaml", tiny("  - id: ok\n    subject: 部署 {{name}} 到 production\n    approve: 要部署 {{name}} 嗎？\n", "flow: deploy\nrev: 1\nsummary: s\nkey: \"{{name}}\"\nparams:\n  name: {}\n"));
	const h = session(repo);
	const result = await h.callTool("flow", { name: "deploy", params: { name: "v3" } });
	assert.equal(result.isError, undefined, text(result));
	const [task] = last(h).tasks;
	assert.equal(task!.subject, "Needs approval: 部署 v3 到 production");
	assert.equal(task!.anchor, "The user approves, quoted: 要部署 v3 嗎？");
	assert.match(task!.description as string, /ask the user "要部署 v3 嗎？" and stop until they answer/);
});

test("the same flow and key are refused while a todo of it is open, and allowed once all are closed", async () => {
	userFlow("tiny.yaml", tiny(TINY_STEPS));
	const h = await withThree();
	assert.equal((await h.callTool("flow", { name: "tiny", params: { name: "n1" } })).isError, undefined);
	await refused(h, { name: "tiny", params: { name: "n1" } }, /flow tiny key n1 already has open todos #4, #5/);
	assert.equal((await h.callTool("flow", { name: "tiny", params: { name: "n2" } })).isError, undefined, "another key is another run");
	await h.call({ action: "update", id: 4, status: "in_progress" });
	await h.call({ action: "update", id: 4, status: "completed" });
	await refused(h, { name: "tiny", params: { name: "n1" } }, /already has open todos #5;/);
	await h.call({ action: "delete", id: 5 });
	const again = await h.callTool("flow", { name: "tiny", params: { name: "n1" } });
	assert.equal(again.isError, undefined, text(again));
	assert.match(text(again), /appended #8–#9/);
});

test("call refusals: unknown template, params, patterns, auth", async () => {
	userFlow("release-pin-install.yaml", RELEASE);
	const h = await withThree();
	await refused(h, { name: "nope" }, /unknown flow nope; known: release-pin-install/);
	await refused(h, { name: "release-pin-install", params: { ...PARAMS, extra: "x" }, auth: AUTH }, /declares no param extra/);
	await refused(h, { name: "release-pin-install", params: { pkg: "pi-x", version: "1.0.0" }, auth: AUTH }, /needs param panes/);
	await refused(h, { name: "release-pin-install", params: { ...PARAMS, version: "0.11" }, auth: AUTH }, /param version "0\.11" does not match/);
	await refused(h, { name: "release-pin-install", params: { ...PARAMS, pkg: "pi-x; rm -rf ~" }, auth: AUTH }, /param pkg .* does not match/);
	await refused(h, { name: "release-pin-install", params: PARAMS }, /needs auth: quote the user's own words/);
	await refused(h, { name: "release-pin-install", params: PARAMS, auth: "  " }, /needs auth/);
	assert.equal(last(h).tasks.length, 3);
});

test("the default param pattern matches a whole value", async () => {
	userFlow("tiny.yaml", tiny(TINY_STEPS));
	const h = await withThree();
	await refused(h, { name: "tiny", params: { name: "a b" } }, /param name "a b" does not match \[A-Za-z0-9\._@\/\+-\]\+/);
	await refused(h, { name: "tiny", params: { name: "ok$(id)" } }, /does not match/);
});

test("template refusals: fields, placeholders, step graph, anchors", async () => {
	const cases: Array<[string, string, RegExp]> = [
		["unknown top field", tiny(TINY_STEPS, "flow: bad\nrev: 1\nsummary: s\nkey: k\nwhen: always\n"), /unknown field "when"/],
		["unknown step field", tiny("  - id: a\n    subject: s\n    anchor: x\n    retry: 3\n", "flow: bad\nrev: 1\nsummary: s\nkey: k\n"), /step a: unknown field "retry"/],
		["unknown param field", tiny(TINY_STEPS, "flow: bad\nrev: 1\nsummary: s\nkey: \"{{name}}\"\nparams:\n  name: { type: string }\n"), /params\.name: unknown field "type"/],
		["undeclared placeholder", tiny("  - id: a\n    subject: s {{nope}}\n    anchor: x\n", "flow: bad\nrev: 1\nsummary: s\nkey: k\n"), /step a\.subject: placeholder \{\{nope\}\} names no declared param/],
		["undeclared placeholder in key", tiny("  - id: a\n    subject: s\n    anchor: x\n", "flow: bad\nrev: 1\nsummary: s\nkey: \"{{v}}\"\n"), /key: placeholder \{\{v\}\}/],
		["duplicate step id", tiny("  - id: a\n    subject: s\n    anchor: x\n  - id: a\n    subject: t\n    anchor: y\n", "flow: bad\nrev: 1\nsummary: s\nkey: k\n"), /step a: duplicate step id/],
		["dangling after", tiny("  - id: a\n    after: [z]\n    subject: s\n    anchor: x\n", "flow: bad\nrev: 1\nsummary: s\nkey: k\n"), /step a: after names z, which is no step/],
		["cycle", tiny("  - id: a\n    after: [b]\n    subject: s\n    anchor: x\n  - id: b\n    after: [a]\n    subject: t\n    anchor: y\n", "flow: bad\nrev: 1\nsummary: s\nkey: k\n"), /steps a, b wait on each other in a cycle/],
		["missing check", tiny("  - id: a\n    subject: s\n", "flow: bad\nrev: 1\nsummary: s\nkey: k\n"), /step a: commands or verdicts are required/],
		["anchor and commands", tiny("  - id: a\n    subject: s\n    anchor: x\n    commands: [npm test]\n", "flow: bad\nrev: 1\nsummary: s\nkey: k\n"), /step a: write commands and verdicts, or anchor, not both/],
		["setup alone", tiny("  - id: a\n    subject: s\n    setup: [npm ci]\n", "flow: bad\nrev: 1\nsummary: s\nkey: k\n"), /step a: commands or verdicts are required/],
		["approve with commands", tiny("  - id: a\n    subject: s\n    approve: q?\n    commands: [npm test]\n", "flow: bad\nrev: 1\nsummary: s\nkey: k\n"), /an approve step takes no check/],
		["verdict shape", tiny("  - id: a\n    subject: s\n    verdicts: [{ kind: vibe, text: ok }]\n", "flow: bad\nrev: 1\nsummary: s\nkey: k\n"), /step a: verdicts\[0\] must be \{ kind: review \| visual \| acceptance \| other, text \}/],
		["commands shape", tiny("  - id: a\n    subject: s\n    commands: npm test\n", "flow: bad\nrev: 1\nsummary: s\nkey: k\n"), /step a: commands must be a list of commands/],
		["approve with anchor", tiny("  - id: a\n    subject: s\n    anchor: x\n    approve: q?\n", "flow: bad\nrev: 1\nsummary: s\nkey: k\n"), /an approve step takes no anchor/],
		["monitor without run", tiny("  - id: a\n    subject: s\n    anchor: x\n    monitor: true\n", "flow: bad\nrev: 1\nsummary: s\nkey: k\n"), /monitor needs run/],
		["numeric default", tiny(TINY_STEPS, "flow: bad\nrev: 1\nsummary: s\nkey: \"{{name}}\"\nparams:\n  name: { default: 0.10 }\n"), /params\.name\.default must be a string; quote it \(YAML read 0\.1\)/],
		["default off its pattern", tiny(TINY_STEPS, "flow: bad\nrev: 1\nsummary: s\nkey: \"{{name}}\"\nparams:\n  name: { default: \"~/x\" }\n"), /default "~\/x" does not match its pattern/],
		["duplicate YAML key", "flow: bad\nflow: bad\nrev: 1\n", /YAML: .*unique/i],
		["auth value", tiny(TINY_STEPS, "flow: bad\nrev: 1\nsummary: s\nauth: yes\nkey: \"{{name}}\"\nparams:\n  name: {}\n"), /auth must be "required" or "none"/],
	];
	for (const [label, body, pattern] of cases) {
		rmSync(join(agentDir, "flows"), { recursive: true, force: true });
		mkdirSync(join(agentDir, "flows"));
		userFlow("bad.yaml", body);
		const h = await withThree();
		const result = await refused(h, { name: "bad", params: { name: "n" } }, pattern);
		assert.ok(text(result).length > 0, label);
	}
});

test("a name defined at both levels is refused, listing both files", async () => {
	const user = userFlow("tiny.yaml", tiny(TINY_STEPS));
	const project = projectFlow("tiny.yaml", tiny(TINY_STEPS));
	const h = await withThree();
	const result = await refused(h, { name: "tiny", params: { name: "n" } }, /flow tiny is defined in more than one file; keep one/);
	assert.ok(text(result).includes(user) && text(result).includes(project));
});

test("one file linked into both levels is one template", async () => {
	const user = userFlow("tiny.yaml", tiny(TINY_STEPS));
	mkdirSync(join(repo, ".pi", "flows"), { recursive: true });
	symlinkSync(user, join(repo, ".pi", "flows", "tiny.yaml"));
	const h = await withThree();
	assert.equal((await h.callTool("flow", { name: "tiny", params: { name: "n" } })).isError, undefined);
});

test("project templates load only in a trusted project", async () => {
	projectFlow("tiny.yaml", tiny(TINY_STEPS));
	const h = await withThree();
	(h.ctx as unknown as Trust).isProjectTrusted = () => false;
	await refused(h, { name: "tiny", params: { name: "n" } }, /unknown flow tiny; known: none \(.*\.pi\/flows not read: pi does not trust this project\)/);
	// A host without the trust API fails closed.
	delete (h.ctx as unknown as Trust).isProjectTrusted;
	await refused(h, { name: "tiny", params: { name: "n" } }, /not read: pi does not trust this project/);
	(h.ctx as unknown as Trust).isProjectTrusted = () => true;
	assert.equal((await h.callTool("flow", { name: "tiny", params: { name: "n" } })).isError, undefined);
});

test("metadata.flow keeps its shape, and the ledger owns the namespace", async () => {
	userFlow("tiny.yaml", tiny(TINY_STEPS));
	const h = await withThree();
	await h.callTool("flow", { name: "tiny", params: { name: "n" } });
	const bad = await h.call({ action: "update", id: 4, metadata: { flow: { name: "tiny", rev: 0, step: "a", key: "n" } } });
	assert.equal(bad.isError, true);
	assert.match(text(bad), /metadata\.flow refused #4: rev must be a whole number from 1/);
	const extra = await h.call({ action: "create", subject: "x", metadata: { flow: { name: "t", rev: 1, step: "a", key: "k", round: 2 } } });
	assert.match(text(extra), /metadata\.flow refused #6: unknown field "round"/);
	const removed = await h.call({ action: "update", id: 4, metadata: { flow: null } });
	assert.equal(removed.isError, undefined, text(removed));
});

test("flow from inside a guard is refused at once", async () => {
	userFlow("tiny.yaml", tiny(TINY_STEPS));
	const h = await withThree();
	let inner: ToolResult | undefined;
	h.emit("todo:guard", {
		v: 1,
		id: "nested",
		check: async () => {
			inner = await h.callTool("flow", { name: "tiny", params: { name: "n" } });
			return undefined;
		},
	});
	await h.call({ action: "create", subject: "trigger" });
	assert.match(text(inner!), /flow called from inside guard nested/);
	assert.equal(last(h).tasks.length, 4);
});

test("a key that renders blank is refused, in a dry run as in a write", async () => {
	userFlow("loose.yaml", tiny(TINY_STEPS, "flow: loose\nrev: 1\nsummary: s\nkey: \"{{name}}\"\nparams:\n  name: { pattern: \"[a-z ]*\" }\n"));
	const h = await withThree();
	await refused(h, { name: "loose", params: { name: "" }, dryRun: true }, /key "\{\{name\}\}" renders blank/);
	await refused(h, { name: "loose", params: { name: "  " } }, /renders blank/);
	assert.equal(last(h).tasks.length, 3);
});

test("a file defines the flow of its own name: a broken file refuses only that name, and is listed", async () => {
	userFlow("tiny.yaml", tiny(TINY_STEPS));
	projectFlow("other.yaml", "flow: [");
	projectFlow("named.yaml", tiny(TINY_STEPS));
	const h = await withThree();
	assert.equal((await h.callTool("flow", { name: "tiny", params: { name: "n" }, dryRun: true })).isError, undefined, "an unrelated broken file blocks nothing else");
	await refused(h, { name: "other" }, /flow other in .*other\.yaml is not a valid template:\n {2}- YAML/);
	await refused(h, { name: "named" }, /flow tiny does not match the file name; name the file tiny\.yaml or the flow named/);
	const listed = text(await h.callTool("flow", {}));
	assert.match(listed, /Not valid templates:/);
	assert.match(listed, /other\.yaml \(other\): YAML/);
	assert.match(listed, /named\.yaml \(named\): flow tiny does not match/);
	assert.match(listed, /^tiny rev 2/m);
});

test("a step's setup, commands and verdicts expand into its check, placeholders filled, with no warning", async () => {
	userFlow("ship.yaml", tiny(
		"  - id: build\n    subject: build {{name}}\n    setup: [npm ci]\n    commands: [\"npm test -- {{name}}\", npm run check]\n    verdicts:\n      - { kind: review, text: \"fresh reviewer on {{name}}\" }\n",
		"flow: ship\nrev: 1\nsummary: s\nkey: \"{{name}}\"\nparams:\n  name: {}\n",
	));
	const h = session(repo);
	const result = await h.callTool("flow", { name: "ship", params: { name: "parser" } });
	assert.equal(result.isError, undefined, text(result));
	assert.doesNotMatch(text(result), /anchor:/);
	const [task] = last(h).tasks;
	assert.deepEqual(task!.check, { setup: ["npm ci"], commands: ["npm test -- parser", "npm run check"], verdicts: [{ kind: "review", text: "fresh reviewer on parser" }] });
	assert.equal(task!.anchor, "`npm test -- parser` `npm run check` · Review verdict: fresh reviewer on parser · setup: npm ci");
	assert.ok(isSnapshotV1(last(h)));
});

test("a step's anchor still expands for this release, with a warning on the result", async () => {
	userFlow("tiny.yaml", tiny(TINY_STEPS));
	const h = session(repo);
	const dry = await h.callTool("flow", { name: "tiny", params: { name: "n" }, dryRun: true });
	assert.match(text(dry), /Flow warning: steps a, b use anchor:, read for this release only; write commands: \(one command per entry\) and verdicts: instead/);
	const result = await h.callTool("flow", { name: "tiny", params: { name: "n" } });
	assert.equal(result.isError, undefined, text(result));
	assert.match(text(result), /Flow warning: steps a, b use anchor:/);
	assert.equal(last(h).tasks[0]!.anchor, "a done");
});

test("a command a param renders into more than one command is refused at expansion", async () => {
	userFlow("chain.yaml", tiny("  - id: a\n    subject: s\n    commands: [\"npm test {{name}}\"]\n", "flow: chain\nrev: 1\nsummary: s\nkey: \"{{name}}\"\nparams:\n  name: { pattern: \".+\" }\n"));
	const h = await withThree();
	await refused(h, { name: "chain", params: { name: "x && rm -rf y" } }, /step a: check\.commands\[0\] "npm test x && rm -rf y" is not one command/);
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, type ExtensionAPI, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import ledger from "../src/index.ts";
import { replayLedger } from "../src/ledger/delta.ts";

// Real SDK replacement and rebind, offline: no prompts, tools, external extensions or services.
test("newSession binds the exact ledger before resources_discover, even before Pi's first flush", async t => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "ledger-sdk-")));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	});
	const initial = SessionManager.create(root, join(root, "journals"));
	initial.appendMessage({ role: "user", content: "fixture", timestamp: Date.now() });
	const tasks = [{ uid: "t_aaaaaaaaaa", id: 3, subject: "queued", status: "pending" }];
	initial.appendCustomEntry("todo/v1", { v: 1, sessionId: initial.getSessionId(), tasks, nextId: 12 });
	let bus: ExtensionAPI["events"] | undefined;
	let transferId = "", from = "";
	const replies: unknown[] = [];
	const send = (op: string, to?: string) => {
		const q = { v: 1, mode: "rotate", op, from, transferId, to, out: undefined as { ok: boolean; bind?: (sm: SessionManager) => void } | undefined };
		bus!.emit("todo-ledger:transfer", q);
		return q.out;
	};
	const runtime = await createAgentSessionRuntime(async ({ cwd, sessionManager, sessionStartEvent }) => {
		const services = await createAgentSessionServices({ cwd, agentDir: root, settingsManager: SettingsManager.inMemory(), resourceLoaderOptions: {
			noContextFiles: true, noExtensions: true, noThemes: true, noSkills: true, noPromptTemplates: true,
			extensionFactories: [pi => {
				bus = pi.events;
				pi.on("resources_discover", (_, ctx) => {
					if (!from) return;
					const to = ctx.sessionManager.getSessionId();
					replies.push(send("claim", to), send("receipt", to));
				});
			}, ledger],
		} });
		const session = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, noTools: "builtin" });
		return { ...session, services, diagnostics: services.diagnostics };
	}, { cwd: root, agentDir: root, sessionManager: initial });
	try {
		runtime.setRebindSession(async session => { await session.bindExtensions({}); });
		await runtime.session.bindExtensions({});
		for (let i = 0; i < 2; i++) {
			from = runtime.session.sessionManager.getSessionId();
			transferId = randomUUID();
			const offer = send("prepare");
			assert.ok(offer?.ok && offer.bind, JSON.stringify(offer));
			const bind = offer.bind;
			const result = await runtime.newSession({ parentSession: runtime.session.sessionFile, setup: async sm => {
				bind(sm);
				assert.equal(existsSync(sm.getSessionFile()!), false);
				sm.appendCustomEntry("test/controller", { transferId });
			} });
			assert.equal(result.cancelled, false);
			assert.deepEqual(replies.splice(0), Array(2).fill({ ok: true, count: 1, transferId }));
			const sm = runtime.session.sessionManager;
			assert.deepEqual(replayLedger(sm.getBranch())?.snapshot, { v: 1, tasks, sessionId: sm.getSessionId(), nextId: 12 });
			sm.appendMessage({ role: "user", content: "fixture", timestamp: Date.now() });
		}
	} finally { await runtime.dispose(); }
});

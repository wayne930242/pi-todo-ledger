import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { load } from "./harness.ts";

/** A transfer must exercise pi's journal, not just the extension's in-process slot. */
export function loadMove(options: NonNullable<Parameters<typeof load>[0]> & { fresh?: boolean } = {}) {
	const dir = process.env.PI_CODING_AGENT_DIR;
	if (!dir) throw new Error("test requires temporary PI_CODING_AGENT_DIR");
	const manager =
		options.manager ?? SessionManager.create(process.cwd(), join(dir, "journals"), { id: options.sessionId ?? randomUUID() });
	if (!options.manager && !options.fresh) manager.appendMessage({ role: "user", content: "start test", timestamp: Date.now() });
	return { ...load({ ...options, manager }), manager };
}

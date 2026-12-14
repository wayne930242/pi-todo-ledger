import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getTodos, listGeneration, sid } from "../state/store.ts";
import { waitParts } from "../state/wait-mark.ts";
import { CONTRACT_VERSION } from "./contract.ts";

export const WAITS_EVENT = "todo:waits";

interface Wait {
	/** Empty only for an older task with no stable identity. */
	uid: string;
	id: number;
	waitsOn?: string;
	until?: string;
}

/** Read the committed list without locking: a guard or a todo:changed listener can ask in the same tick. */
function openWaits(sessionId: string): Wait[] {
	const now = Date.now();
	const waits: Wait[] = [];
	for (const task of getTodos(sessionId)) {
		const mark = waitParts(task, now);
		if (!mark.waitsOn && !mark.until) continue;
		const uid = typeof task.uid === "string" ? task.uid : "";
		waits.push({ uid, id: task.id, ...mark });
	}
	return waits;
}

/** The runtime that received the query owns the reply, including in headless sessions. */
export function registerWaitQuery(pi: ExtensionAPI): void {
	let active: { ctx: ExtensionContext; id: string } | undefined;
	pi.on("session_start", (_event, ctx) => {
		active = undefined;
		try { active = { ctx, id: sid(ctx) }; } catch { /* A stale context has no active list. */ }
	});
	pi.on("session_shutdown", () => { active = undefined; });
	pi.events.on(WAITS_EVENT, payload => {
		if (!active?.id || !payload || typeof payload !== "object" || Array.isArray(payload)) return;
		const req = payload as Record<string, unknown>;
		const { id, ctx } = active;
		try {
			if (req.v !== CONTRACT_VERSION || req.out !== undefined || sid(ctx) !== id || !listGeneration(id)) return;
			Reflect.set(req, "out", { sessionId: id, waits: openWaits(id) });
		} catch { /* Replaced runtime or unwritable reply slot: leave the query unanswered. */ }
	});
}

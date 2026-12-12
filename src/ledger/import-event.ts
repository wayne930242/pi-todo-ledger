import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { listGeneration, sid } from "../state/store.ts";
import { CONTRACT_VERSION } from "./contract.ts";
import type { FinishCall } from "./finish-call.ts";
import { transfer } from "./transfer.ts";
import type { TransferWriters } from "./transfer-writers.ts";

export const IMPORT_EVENT = "todo:import";
export type ImportReply = { ok: true; ids: number[] } | { ok: false; refusal: string };

interface Session {
	ctx: ExtensionContext;
	id: string;
	manager: ExtensionContext["sessionManager"];
}

const refuse = (refusal: string): ImportReply => ({ ok: false, refusal });

/** Claim the reply slot before queuing any work. Only the active runtime can append to its own journal. */
export function registerImport(pi: ExtensionAPI, finish: FinishCall, writers: TransferWriters): void {
	let active: Session | undefined;
	pi.on("session_start", (_event, ctx) => {
		active = undefined;
		try {
			active = { ctx, id: sid(ctx), manager: ctx.sessionManager };
		} catch { /* A stale context cannot answer. */ }
	});
	pi.on("session_shutdown", () => { active = undefined; });

	pi.events.on(IMPORT_EVENT, (payload) => {
		const session = active;
		if (!session?.id || !payload || typeof payload !== "object" || Array.isArray(payload)) return;
		const req = payload as Record<string, unknown>;
		const { ctx, id, manager } = session;
		const current = () => session === active && ctx.sessionManager === manager && sid(ctx) === id;
		try {
			if (req.v !== CONTRACT_VERSION || req.sessionId !== id || req.out !== undefined || !current() || !listGeneration(id)) return;
			const { promise, resolve } = Promise.withResolvers<ImportReply>();
			if (!Reflect.set(req, "out", promise) || Reflect.get(req, "out") !== promise) return;
			resolve(append(req, ctx, current));
		} catch { /* A stale session or an unwritable reply slot must not start an import. */ }
	});

	async function append(req: Record<string, unknown>, ctx: ExtensionContext, current: () => boolean): Promise<ImportReply> {
		try {
			const { path } = req;
			if (req.append !== true) return refuse("todo:import requires append: true");
			if (typeof path !== "string" || !path.trim() || req.session !== undefined) {
				return refuse("todo:import requires a move file path, not a session");
			}
			const input = { action: "import", path, append: true };
			const { tool, imported } = await transfer(ctx, "import", input, ctx.signal, finish, writers, current);
			return imported ? { ok: true, ids: imported } : refuse(tool.details.error ?? "import not confirmed");
		} catch (error) {
			return refuse(error instanceof Error ? error.message : String(error));
		}
	}
}

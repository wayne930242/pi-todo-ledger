import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { listGeneration, sid } from "../state/store.ts";
import { CONTRACT_VERSION } from "./contract.ts";
import type { FinishCall } from "./finish-call.ts";
import { transfer } from "./transfer.ts";
import type { TransferWriters } from "./transfer-writers.ts";

export const IMPORT_EVENT = "todo:import";
export const MOVE_EVENT = "todo:move";
export const MOVE_CAPABLE_EVENT = "todo:move-capable";
type Refusal = { ok: false; refusal: string };
export type ImportReply = { ok: true; ids: number[] } | Refusal;
export type MoveReply = { ok: true; movePath: string } | Refusal;

interface Session {
	ctx: ExtensionContext;
	id: string;
	manager: ExtensionContext["sessionManager"];
}

const refuse = (refusal: string): Refusal => ({ ok: false, refusal });

/** Claim the reply slot before queuing any work. Only the active runtime can append to its own journal. */
export function registerTransferEvents(pi: ExtensionAPI, finish: FinishCall, writers: TransferWriters): void {
	let active: Session | undefined;
	pi.on("session_start", (_event, ctx) => {
		active = undefined;
		try {
			active = { ctx, id: sid(ctx), manager: ctx.sessionManager };
		} catch { /* A stale context cannot answer. */ }
	});
	pi.on("session_shutdown", () => { active = undefined; });

	for (const event of [IMPORT_EVENT, MOVE_EVENT, MOVE_CAPABLE_EVENT] as const) pi.events.on(event, (payload) => {
		const session = active;
		if (!session?.id || !payload || typeof payload !== "object" || Array.isArray(payload)) return;
		const req = payload as Record<string, unknown>;
		const { ctx, id, manager } = session;
		const current = () => session === active && ctx.sessionManager === manager && sid(ctx) === id;
		try {
			if (req.v !== CONTRACT_VERSION || req.sessionId !== id || req.out !== undefined || !current() || !listGeneration(id)) return;
			if (event === MOVE_CAPABLE_EVENT) {
				Reflect.set(req, "out", true);
				return;
			}
			const { promise, resolve } = Promise.withResolvers<ImportReply | MoveReply>();
			if (!Reflect.set(req, "out", promise) || Reflect.get(req, "out") !== promise) return;
			resolve(answer(event, req, ctx, current));
		} catch { /* A stale session or an unwritable reply slot must not start a transfer. */ }
	});

	async function answer(event: typeof IMPORT_EVENT | typeof MOVE_EVENT, req: Record<string, unknown>, ctx: ExtensionContext, current: () => boolean): Promise<ImportReply | MoveReply> {
		try {
			if (event === MOVE_EVENT) {
				const { ids, to, expected } = req;
				if (!Array.isArray(expected)) return refuse("todo:move requires expected: the complete snapshot tasks");
				if (!Array.isArray(ids) || typeof to !== "string") return refuse("todo:move requires ids and a destination (to)");
				if (req.dropBlockers !== undefined) return refuse("todo:move does not accept dropBlockers");
				// Detach both arrays before the caller regains control. Only tool arguments reach the guards.
				const input = { action: "move", ids: [...ids], to };
				const { tool } = await transfer(ctx, "move", input, ctx.signal, finish, writers, current, structuredClone(expected));
				const { movePath, error } = tool.details;
				return movePath ? { ok: true, movePath } : refuse(error ?? "move not confirmed");
			}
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

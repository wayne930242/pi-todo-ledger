import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { listGeneration, sid } from "../state/store.ts";

/** Pin the branch at enqueue, then pin its (possibly advanced) tip again before preparing a proposal. */
export function branchWitness(ctx: ExtensionContext): () => boolean {
	const session = sid(ctx), sm = ctx.sessionManager, leaf = sm.getLeafId?.();
	const generation = listGeneration(session);
	return () => {
		if (sid(ctx) !== session || (generation !== undefined && listGeneration(session) !== generation)) return false;
		return !leaf || leaf === sm.getLeafId() || sm.getBranch().some(entry => entry.id === leaf);
	};
}

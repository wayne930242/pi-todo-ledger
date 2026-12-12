import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { listOnBranch } from "../state/replay.ts";
import { withSessionLock } from "../state/session-lock.ts";
import { getState, sid } from "../state/store.ts";
import type { TaskMutationParams } from "../tool/types.ts";
import { ABORTED, blockedWrite, type FinishCall, refuse } from "./finish-call.ts";
import { runningGuard } from "./guards.ts";
import { importMove, sendMove } from "./move-file.ts";
import { completionProof } from "./nested-view.ts";
import { branchWitness } from "./transfer-branch.ts";
import { TransferJournal } from "./transfer-journal.ts";
import type { TransferWriters } from "./transfer-writers.ts";

interface TransferResult {
	tool: Awaited<ReturnType<FinishCall>>;
	/** Only a confirmed import has ids. A verified receipt added none. */
	imported?: number[];
}

/** Both the tool and todo:import pin the branch before joining the queue, then propose and commit under the same lock. */
export async function transfer(
	ctx: ExtensionContext, action: "move" | "import", input: TaskMutationParams, signal: AbortSignal | undefined,
	finish: FinishCall, writers: TransferWriters, current: () => boolean = () => true,
): Promise<TransferResult> {
	const id = sid(ctx);
	const fail = (message: string, state = getState(id)) => ({ tool: refuse(action, input, state, message) });
	const guard = runningGuard(id);
	if (guard !== undefined) return fail(`todo called from inside guard ${guard}`);
	const enqueued = branchWitness(ctx);
	return withSessionLock(id, async () => {
		const blocked = blockedWrite(id);
		if (blocked) return fail(blocked);
		if (!current() || !enqueued()) return fail("session branch changed while transfer was queued");
		const prepared = branchWitness(ctx);
		const onOriginalBranch = () => current() && enqueued() && prepared();
		const before = listOnBranch(ctx);
		if (signal?.aborted) return fail(ABORTED, before);
		let journal: TransferJournal;
		let result: Awaited<ReturnType<typeof importMove>>;
		try {
			journal = new TransferJournal(ctx.sessionManager, writers);
			journal.checkCurrent();
			if (action === "move") return { tool: await sendMove(finish, before, id, ctx.cwd, input, signal, onOriginalBranch, journal) };
			result = await importMove(before, id, ctx.cwd, input, signal);
		} catch (error) {
			return fail(signal?.aborted ? ABORTED : error instanceof Error ? error.message : String(error), before);
		}
		const proof = completionProof(ctx, undefined);
		const tool = await finish(id, ctx.cwd, action, input, before, result, signal, onOriginalBranch, journal, "tool", proof.runs, proof.fails);
		if (("isError" in tool && tool.isError) || tool.details.error) return { tool };
		if (result.op.kind === "received") return { tool, imported: [] };
		return { tool, imported: result.op.kind === "import" ? result.op.taskIds : undefined };
	});
}

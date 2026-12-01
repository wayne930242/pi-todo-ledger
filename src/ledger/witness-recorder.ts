/**
 * Records witnessed runs (witness.ts): when this session's `bash` tool finishes with exit 0 while one of its todos is open and bound to
 * a branch, the ledger reads each bound branch's head and appends a `todo/witness` entry naming the command and those heads. A session
 * with no open bound todo reads no git. A head that cannot be read is left out; a run with none is not recorded, and its result says so.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getState, sid } from "../state/store.ts";
import { sanitizeTerminalText } from "../tool/sanitize.ts";
import { commitOf, GitReadError } from "./git-branch.ts";
import { type BoundBranch, boundBranchOf } from "./head-evidence.ts";
import { MAX_WITNESSED_COMMAND, WITNESS_ENTRY_TYPE, type Witness, type WitnessHead } from "./witness.ts";

const record = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** The head of `binding`'s branch, `undefined` when it no longer exists, or why it could not be read. */
async function headOf(binding: BoundBranch): Promise<WitnessHead | undefined | { why: string }> {
	try {
		const sha = await commitOf(binding.repo, `refs/heads/${binding.ref}`);
		return sha ? { repo: binding.repo, ref: binding.ref, sha } : undefined;
	} catch (error) {
		if (!(error instanceof GitReadError)) throw error;
		return { why: error.message };
	}
}

export function registerWitnessRecorder(pi: ExtensionAPI) {
	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "bash" || event.isError) return;
		const out = event.structuredContent;
		if (record(out) && out.exit_code !== undefined && out.exit_code !== 0) return;
		const command = event.input.command;
		if (typeof command !== "string" || !command.trim()) return;
		const session = sid(ctx);
		const bindings = new Map<string, BoundBranch>();
		for (const task of getState(session).tasks) {
			const binding = task.status === "pending" || task.status === "in_progress" ? boundBranchOf(task) : undefined;
			if (binding) bindings.set(`${binding.repo}\0${binding.ref}`, binding);
		}
		if (!bindings.size) return;
		const note = (why: string) => ({
			content: [...event.content, { type: "text" as const, text: `Todo witness: ${sanitizeTerminalText(why)}` }],
			structuredContent: event.structuredContent,
		});
		if (command.length > MAX_WITNESSED_COMMAND) return note(`a command over ${MAX_WITNESSED_COMMAND} characters is not witnessed`);
		const reads = await Promise.all([...bindings.values()].map(headOf));
		const heads = reads.filter((r): r is WitnessHead => !!r && "sha" in r);
		const failed = reads.flatMap((r) => (r && "why" in r ? [r.why] : []));
		if (heads.length) {
			const witness: Witness = { v: 1, session, toolCallId: event.toolCallId, command, at: new Date().toISOString(), heads };
			pi.appendEntry(WITNESS_ENTRY_TYPE, witness);
		}
		if (failed.length) return note(`${failed.join("; ")}: this run is not witnessed on that branch's head`);
	});
}

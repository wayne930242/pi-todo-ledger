import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { TaskState } from "../state/state.ts";
import type { TaskMutationParams } from "../tool/types.ts";
import { type FinishCall, refuse } from "./finish-call.ts";
import type { TransferJournal } from "./transfer-journal.ts";
import { toSnapshot } from "./contract.ts";
import { type MoveFile, prepareMove, receiveMove } from "./move.ts";

/** Publish complete bytes only; neither session names nor caller-supplied paths select the output. */
async function publish(file: MoveFile): Promise<string> {
	const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
	const dir = resolve(getAgentDir(), "todo-ledger", "moves");
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const path = join(dir, `${file.moveId}.json`),
		temp = join(dir, `.${randomUUID()}.tmp`);
	try {
		await writeFile(temp, JSON.stringify(file), { flag: "wx", mode: 0o600 });
		await rename(temp, path);
	} finally {
		await rm(temp, { force: true });
	}
	return path;
}

/** Caller holds the source session lock. Never publish before validators, guards and the snapshot append succeed. */
export async function sendMove(
	finish: FinishCall,
	before: TaskState,
	from: string,
	cwd: string,
	params: TaskMutationParams,
	signal: AbortSignal | undefined,
	onOriginalBranch: () => boolean,
	journal: TransferJournal,
) {
	const { change, file } = prepareMove(before, from, params);
	const state = change?.state ?? before;
	const result = change ? await finish(from, cwd, "move", params, before, change, signal, onOriginalBranch, journal) : undefined;
	if (result && ("isError" in result || result.details.error)) return result;
	if (!change) journal.confirm(toSnapshot(before, from), true);
	let path: string;
	try {
		path = await publish(file);
	} catch (e) {
		return refuse("move", params, state, `move recorded but file not published; retry the same ids and destination: ${String(e)}`);
	}
	const details = result?.details ?? {
		action: "move" as const,
		params: structuredClone(params),
		tasks: structuredClone(state.tasks),
		nextId: state.nextId,
	};
	return {
		details: { ...details, movePath: path },
		content: [
			{
				type: "text" as const,
				text: `${result?.content[0]?.text ?? "Already moved"}; import with append:true from ${JSON.stringify(path)}`,
			},
		],
	};
}

export async function importMove(before: TaskState, self: string, cwd: string, input: TaskMutationParams, signal?: AbortSignal) {
	if (!input.path || input.session !== undefined) throw new Error("append:true requires a move file path, not a session");
	const bytes = await readFile(resolve(cwd, input.path), { encoding: "utf8", signal });
	return receiveMove(before, self, JSON.parse(bytes));
}

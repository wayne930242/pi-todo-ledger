/**
 * What each side of the nested ledger reads of the other (CONTRACT.md, Nested ledger). The child shows its parent item as a read-only
 * header on `list` and `get`, read from the parent's session file, never copied into its tasks. The parent shows a rollup line per todo
 * (rollup-read.ts) and, on `get`, expands a launched todo: the children's todos, their phases and their witnessed runs, read from the
 * session files its launches recorded (`metadata.herdr.runs[].session`). A child's witnessed runs of the parent's own check count for the
 * parent (Boss decision 7): `childProof` reads them from those files, never from a report.
 */

import { resolve } from "node:path";
import type { TaskState } from "../state/state.ts";
import { sanitizeTerminalText } from "../tool/sanitize.ts";
import type { Task } from "../tool/types.ts";
import { listView } from "../view/plan.ts";
import { checkFacts, neverRan } from "./check-status.ts";
import { renderCheckBlock } from "./check-view.ts";
import { history } from "./herdr-runs.ts";
import { type ImpactFact, impactsOn } from "./impact.ts";
import { launchedFiles } from "./launch-record.ts";
import { linkNote, parentTask } from "./parent-link.ts";
import { readSessionLedger } from "./session-tail.ts";
import { inheritedProof } from "./rotation-proof.ts";
import { failuresOn, type Witness, witnessesOn } from "./witness.ts";

const clean = (text: string) => sanitizeTerminalText(text);

/** The header line that tells a child how its own todos relate to the parent item. */
export const SUBDIVIDE =
	"Todos in this list only subdivide the parent item: create one only for a step smaller than it, with a check that covers that step. A child doing the whole item creates none and works the parent's check.";

/**
 * The read-only header of a child's `list` and `get`: the parent item's subject, status and check instructions, with its phase as this
 * session's witnessed runs (`runs`, `fails`) stand; and a note on the launch variables, if any. `undefined` for a list with no parent.
 */
export async function parentHeader(session: string, state: TaskState, cwd: string, runs: readonly Witness[], fails: readonly Witness[], impacts: readonly ImpactFact[] = []): Promise<string | undefined> {
	const note = linkNote(session);
	const link = state.parent;
	const lines: string[] = [];
	if (link) {
		const found = parentTask(link);
		if ("why" in found) lines.push(`Parent item ${clean(link.item)} (read-only): cannot be read: ${clean(found.why)}`, `  ${SUBDIVIDE}`);
		else {
			const { task } = found;
			const uid = typeof task.uid === "string" ? ` ${clean(task.uid)}` : "";
			lines.push(`Parent item #${task.id}${uid} [${task.status}] ${clean(task.subject)} (read-only, from ${clean(link.session)})`, `  ${SUBDIVIDE}`);
			const facts = await checkFacts(task, runs, fails, impacts, true);
			const block = facts && renderCheckBlock(task, facts, cwd);
			// The child cannot record the parent's verdicts: its launcher does.
			if (block) lines.push(...block.split("\n").filter((line) => !line.startsWith("  record:")).map((line) => `  ${line}`));
			else lines.push("  The parent item has no check.");
		}
	}
	if (note) lines.push(`Parent link: ${note}`);
	return lines.length ? lines.join("\n") : undefined;
}

/** The session files `task`'s launches recorded: each run's own file and the files its ends named. */
function childFiles(task: Task): Array<{ name: string; id: string; file: string }> {
	const out: Array<{ name: string; id: string; file: string }> = [];
	for (const run of history(task.metadata?.herdr).runs) {
		for (const file of [run.session, ...(Array.isArray(run.also) ? run.also : [])]) {
			if (typeof file === "string" && file.startsWith("/") && !out.some((o) => o.file === resolve(file))) out.push({ name: run.name, id: run.id, file: resolve(file) });
		}
	}
	return out;
}

/** The launching session as a child's link names it: its session file and id. */
export interface Launcher {
	file: string | undefined;
	session: string;
}

/** Whether `link`, a child's `parent`, names `task` in `launcher`'s session: its uid, or `<session8>#<id>` of that session. */
function linksTo(link: { session: string; item: string } | undefined, task: Task, launcher: Launcher): boolean {
	if (!link || !launcher.file || resolve(link.session) !== resolve(launcher.file)) return false;
	if (typeof task.uid === "string" && link.item === task.uid) return true;
	const local = /^([a-f0-9]{8})#([1-9]\d*)$/i.exec(link.item);
	return !!local && launcher.session.slice(0, 8).toLowerCase() === local[1].toLowerCase() && Number(local[2]) === task.id;
}

/**
 * The witnessed passing and failing runs that `task`'s children recorded in their own session files (Boss decision 7). Only the files the
 * launch hook recorded for the todo (`files`, launch-record.ts) are read, never paths in `metadata.herdr`, which any `todo` call may
 * rewrite; and only a file whose list links to this todo in `launcher`'s session counts.
 */
export function childProof(task: Task | undefined, files: readonly string[], launcher: Launcher) {
	const runs: Witness[] = [];
	const fails: Witness[] = [];
	const impacts: ImpactFact[] = [];
	if (!task) return { runs, fails, impacts };
	for (const file of files) {
		const ledger = readSessionLedger(file);
		if (typeof ledger === "string" || !linksTo(ledger.snapshot?.parent, task, launcher)) continue;
		runs.push(...ledger.runs);
		fails.push(...ledger.fails);
		impacts.push(...ledger.impacts);
	}
	return { runs, fails, impacts };
}

/** A session as the completion gate reads it: its branch, and its session file, which a child's link names. */
export type ProofSession = { sessionManager: { getSessionId(): string; getBranch(): Iterable<unknown>; getSessionFile?(): string | undefined } };

/**
 * The runs a completion of `task` in `ctx`'s session is judged on, read lazily: the session's own witnessed runs, and those of the
 * children the launch hook recorded for it (Boss decision 7).
 */
export function completionProof(ctx: ProofSession, task: Task | undefined) {
	let kids: ReturnType<typeof childProof> | undefined;
	const ofKids = () => (kids ??= childProof(task, launchedFiles(ctx, task?.uid), { file: ctx.sessionManager.getSessionFile?.(), session: ctx.sessionManager.getSessionId() }));
	let previous: ReturnType<typeof inheritedProof> | undefined;
	const inherited = () => previous ??= inheritedProof(ctx.sessionManager, task, (files, launcher) => childProof(task, files, launcher));
	return {
		runs: () => [...inherited().runs, ...witnessesOn(ctx), ...ofKids().runs],
		fails: () => [...inherited().fails, ...failuresOn(ctx), ...ofKids().fails],
		impacts: () => [...inherited().impacts, ...impactsOn(ctx), ...ofKids().impacts],
	};
}

const MAX_RUNS = 8;

/** `get`'s expansion of a launched todo: per child session file, its todos with their phases, and its witnessed runs. */
export async function childrenView(task: Task): Promise<string | undefined> {
	const kids = childFiles(task);
	if (!kids.length) return undefined;
	const lines: string[] = [];
	for (const kid of kids) {
		const head = `child ${clean(kid.name)} (run ${clean(kid.id)}, ${clean(kid.file)})`;
		const ledger = readSessionLedger(kid.file);
		if (typeof ledger === "string") {
			lines.push(`${head}: ${clean(ledger)}`);
			continue;
		}
		const { shown: tasks } = listView((ledger.snapshot?.tasks ?? []).filter(t => t.status !== "deleted"), undefined, true);
		const done = tasks.filter((t) => t.status === "completed").length;
		lines.push(`${head}: ${tasks.length ? `${done}/${tasks.length} todos done` : "no todos (it works the item itself)"}`);
		for (const t of tasks) {
			const facts = await checkFacts(t, ledger.runs, ledger.fails, ledger.impacts);
			lines.push(`  #${t.id} [${t.status}] ${clean(t.subject)}${facts ? ` (check ${facts.phase})` : ""}`);
		}
		const ran = [...ledger.runs.map((run) => ({ run, red: false })), ...ledger.fails.map((run) => ({ run, red: true }))]
			.sort((a, b) => a.run.at.localeCompare(b.run.at))
			.slice(-MAX_RUNS);
		ran.forEach(({ run, red }, i) => {
			const exit = red && neverRan(run) ? `did not run (exit ${run.exitCode})` : red ? `red (exit ${run.exitCode ?? "?"})` : "green";
			const on = run.heads.map((h) => `${clean(h.ref)} @ ${h.sha.slice(0, 12)}`).join(", ");
			lines.push(`  ${i ? "           " : "witnessed: "}"${clean(run.command)}" ${exit} on ${on} (${clean(run.at)})`);
		});
	}
	return lines.join("\n");
}

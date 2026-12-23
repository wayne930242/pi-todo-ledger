import type { Handover, Task } from "../tool/types.ts";
import type { TaskState } from "./state.ts";
import { isOpen } from "./list-order.ts";
import { withoutWait } from "./wait-mark.ts";

/**
 * Work that left this list for another owner, such as a merge-train car (CONTRACT.md, "Hand a todo over"). The holder of the receipt
 * records it in code: these steps never run for a `todo` call, judge no check and claim no pass. Pure, like the reducer.
 */

/** The links Straw Boss puts in `waitsOn`. It owns their meaning; the ledger only compares them. */
const LINK = /^(?:car:[0-9a-f]{7,40}|todo:(?:t_[a-z2-7]{10}|[0-9a-f]{8}#[1-9]\d*)|release:[^\s/]+\/[^\s/@]+@\S+|(?:train|ticket|item):\S+)$/;
const spell = (token: string) => (token.startsWith("car:") ? token.toLowerCase() : token);

/** The distinct links of a list that holds nothing else, or `undefined`. */
export function linksOf(value: unknown): string[] | undefined {
	if (typeof value !== "string") return undefined;
	const links = value.trim().split(/\s+/).map(spell);
	return links.every((link) => LINK.test(link)) ? [...new Set(links)] : undefined;
}

/** A car may be named by a shorter sha than its receipt has. */
function sameLink(a: string, b: string): boolean {
	return a === b || (a.startsWith("car:") && b.startsWith("car:") && (a.startsWith(b) || b.startsWith(a)));
}
const holdsLink = (links: readonly string[], link: string) => links.some((l) => sameLink(l, link));
const sameLinks = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((link) => holdsLink(b, link));

/** The hand-over that closed `task`. A tombstone keeps the record of one, but is no longer handed over. */
export function handedOver(task: Pick<Task, "status" | "handedOver">): Handover | undefined {
	return task.status === "completed" ? task.handedOver : undefined;
}

/** Whether a closed task still holds its dependents: it was handed over, and some link of that has not settled. */
export function holdsDependents(task: Task): boolean {
	const links = linksOf(handedOver(task)?.to);
	return !!links && !links.every((link) => task.settled?.some((s) => sameLink(s.link, link)));
}

/** The blockers of an open task that are handed over and not settled. */
export function heldBy(task: Task, tasks: readonly Task[]): number[] {
	if (!isOpen(task) || !task.blockedBy?.length) return [];
	return task.blockedBy.filter((id) => tasks.some((t) => t.id === id && holdsDependents(t)));
}

export type RefusalCode =
	/** A malformed request: asking again cannot help. */
	| "invalid"
	/** The ledger cannot write now; nothing is known of the todo. Ask again, or ask the session that holds the list. */
	| "blocked"
	/** No such todo on this branch, or it is deleted. */
	| "unknown"
	/** It is another session's now (`movedTo`). */
	| "moved"
	/** To hand over: it was completed on its own. */
	| "closed"
	/** To reopen: no hand-over closed it. */
	| "not-handed-over"
	/** The list already knows something later. */
	| "stale";
export interface Refusal { ok: false; code: RefusalCode; refusal: string; movedTo?: string }
export interface TodoReply { ok: true; changed: boolean; id: number; uid?: string; status: Task["status"] }
interface Row { id: number; uid?: string }
export interface SettleReply { ok: true; changed: boolean; cleared: Array<Row & { waitsOn?: string; until?: string }>; released: Row[] }

/** `next` is absent when there is nothing to write. */
export interface Outcome<R> { reply: R | Refusal; next?: TaskState }

export const refusal = (code: RefusalCode, why: string): Refusal => ({ ok: false, code, refusal: why });
const row = (task: Task): Row => ({ id: task.id, ...(task.uid !== undefined && { uid: task.uid }) });
const replyOf = (task: Task, changed: boolean): TodoReply => ({ ok: true, changed, ...row(task), status: task.status });
const replaceTask = (state: TaskState, task: Task): TaskState => ({ ...state, tasks: state.tasks.map((t) => (t.id === task.id ? task : t)) });
const written = (state: TaskState, task: Task): Outcome<TodoReply> => ({ reply: replyOf(task, true), next: replaceTask(state, task) });
const kept = (task: Task): Outcome<TodoReply> => ({ reply: replyOf(task, false) });

const LOCAL = /^([0-9a-f]{8})#([1-9]\d*)$/i;
function find(state: TaskState, session: string, item: string): Task | Refusal {
	const local = LOCAL.exec(item);
	const task = local
		? local[1].toLowerCase() === session.slice(0, 8).toLowerCase() ? state.tasks.find((t) => t.id === Number(local[2])) : undefined
		: state.tasks.find((t) => t.uid === item);
	if (task?.moved) return { ...refusal("moved", `#${task.id} was moved to session ${task.moved.to}`), movedTo: task.moved.to };
	return task && task.status !== "deleted" ? task : refusal("unknown", `no todo ${item} on this branch${task ? ": it was deleted" : ""}`);
}

/** Within one car the times order its trips; a car that was never returned is new whatever its time. */
export function handOver(state: TaskState, session: string, input: { item: string; links: string[]; receipt: string; line: string; at: string }): Outcome<TodoReply> {
	const task = find(state, session, input.item);
	if ("ok" in task) return { reply: task };
	const { links, receipt, line, at } = input;
	const current = handedOver(task);
	if (current) {
		if (at <= current.at) return sameLinks(linksOf(current.to) ?? [], links) ? kept(task)
			: { reply: refusal("stale", `#${task.id} was already handed over to ${current.to} at ${current.at}`) };
	} else if (!isOpen(task)) return { reply: refusal("closed", `#${task.id} was completed without a hand-over`) };
	const past = task.returned?.find((r) => at <= r.at && holdsLink(links, r.link));
	if (past) return { reply: refusal("stale", `${past.link} came back to #${task.id} at ${past.at}, after this receipt`) };
	const { metadata: before, ...rest } = task;
	const metadata = withoutWait(before);
	return written(state, { ...rest, status: "completed", ...(metadata && { metadata }), handedOver: { to: links.join(" "), receipt, line, at } });
}

export function reopen(state: TaskState, session: string, input: { item: string; link: string; reason: string; at: string }): Outcome<TodoReply> {
	const task = find(state, session, input.item);
	if ("ok" in task) return { reply: task };
	const { reason, at } = input;
	const current = handedOver(task);
	if (!current) {
		const known = isOpen(task) && task.returned?.some((r) => at <= r.at && sameLink(r.link, input.link));
		return known ? kept(task) : { reply: refusal("not-handed-over", `#${task.id} is ${task.status}, and no hand-over to ${input.link} closed it`) };
	}
	const link = linksOf(current.to)?.find((l) => sameLink(l, input.link));
	if (!link || at <= current.at) {
		return { reply: refusal("stale", `#${task.id} was handed over to ${current.to} at ${current.at}; the return of ${input.link} at ${at} is not from there`) };
	}
	const { handedOver: _closed, ...rest } = task;
	return written(state, { ...rest, status: "in_progress", returned: [...(task.returned ?? []), { link, reason, at, handedOver: current }] });
}

/** The link of origin is the identity: a todo made from it, even one deleted since, is never made again. */
export function followUp(state: TaskState, input: { links: string[]; subject: string; lines: string[]; uid: string }): Outcome<TodoReply> {
	const made = state.tasks.find((t) => t.source !== undefined && sameLinks(linksOf(t.source) ?? [], input.links));
	if (made) return kept(made);
	const task: Task = { id: state.nextId, uid: input.uid, subject: input.subject, status: "pending", description: input.lines.map((text) => `- ${text}`).join("\n"), source: input.links.join(" ") };
	return { reply: replyOf(task, true), next: { ...state, tasks: [...state.tasks, task], nextId: state.nextId + 1 } };
}

/** What `link` stood for has happened: drop it from every open wait, and mark the todos handed over to it, whose dependents may then start. */
export function settle(state: TaskState, input: { link: string; line: string; at: string }): Outcome<SettleReply> {
	const { link, line, at } = input;
	const cleared: SettleReply["cleared"] = [];
	const tasks = state.tasks.map((task): Task => {
		const settled = [...(task.settled ?? []), { link, line, at }];
		if (holdsDependents(task) && holdsLink(linksOf(task.handedOver!.to)!, link) && !task.settled?.some((s) => sameLink(s.link, link))) return { ...task, settled };
		const waitsOn = task.metadata?.waitsOn;
		const waits = isOpen(task) ? linksOf(waitsOn) : undefined;
		if (!waits || !holdsLink(waits, link)) return task;
		const left = (waitsOn as string).trim().split(/\s+/).filter((token) => !sameLink(spell(token), link)).join(" ");
		const { waitsOn: _done, ...others } = task.metadata!;
		const metadata = { ...others, ...(left && { waitsOn: left }) };
		const { metadata: _before, ...rest } = task;
		cleared.push({ ...row(task), ...(left && { waitsOn: left }), ...(typeof others.until === "string" && { until: others.until }) });
		return { ...rest, ...(Object.keys(metadata).length && { metadata }), settled };
	});
	if (tasks.every((task, i) => task === state.tasks[i])) return { reply: { ok: true, changed: false, cleared: [], released: [] } };
	const free = (task: Task) => !tasks.some((t) => task.blockedBy?.includes(t.id) && (isOpen(t) || holdsDependents(t)));
	const released = tasks.filter((task) => heldBy(task, state.tasks).length && free(task)).map(row);
	return { reply: { ok: true, changed: true, cleared, released }, next: { ...state, tasks } };
}

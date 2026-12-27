import type { Handover, Task } from "../tool/types.ts";
import type { TaskState } from "./state.ts";
import { isOpen } from "./list-order.ts";
import { waitParts, withoutWait } from "./wait-mark.ts";

/**
 * Work that left this list for another owner, such as a merge-train car (CONTRACT.md, "Hand a todo over"). The holder of the receipt
 * records it in code: these steps never run for a `todo` call, judge no check and claim no pass. Pure, like the reducer.
 */

/** The links Straw Boss puts in `waitsOn`. It owns their meaning; the ledger only compares them. */
const LINK = /^(?:car:[0-9a-f]{7,40}|todo:(?:t_[a-z2-7]{10}|[0-9a-f]{8}#[1-9]\d*)|release:[^\s/]+\/[^\s/@]+@\S+|wait:[0-9a-f]{12}|(?:train|ticket|item):\S+)$/;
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
/** Whether `log` has `link` at that time or later: this is a repeat, or something later has overtaken it. */
const knows = (log: ReadonlyArray<{ link: string; at: string }> | undefined, link: string, at: string) => !!log?.some((e) => at <= e.at && sameLink(e.link, link));
/** `task` without the landings of `link` up to `at`, and with `more`. */
function withLandings({ settled, ...task }: Task, link: string, at: string, more: NonNullable<Task["settled"]> = []): Task {
	const landings = [...(settled ?? []).filter((e) => at < e.at || !sameLink(e.link, link)), ...more];
	return { ...task, ...(landings.length && { settled: landings }) };
}

/** The hand-over that closed `task`. A tombstone keeps the record of one, but is no longer handed over. */
export function handedOver(task: Pick<Task, "status" | "handedOver">): Handover | undefined {
	return task.status === "completed" ? task.handedOver : undefined;
}

/** What a file may bring in: a hand-over on a task that is not closed would make its later completion look like one. */
export function withoutStrayHandover(task: Task): Task {
	if (!task.handedOver || task.status === "completed") return task;
	const { handedOver: _stray, ...rest } = task;
	return rest;
}

/** The links a task was handed over to that have not settled. While there is one, the closed task still holds its dependents. */
export function unsettled(task: Task): string[] {
	return (linksOf(handedOver(task)?.to) ?? []).filter((link) => !task.settled?.some((s) => sameLink(s.link, link)));
}

/** The blockers of an open task that are handed over and not settled. */
export function heldBy(task: Task, tasks: readonly Task[]): number[] {
	if (!isOpen(task) || !task.blockedBy?.length) return [];
	return task.blockedBy.filter((id) => tasks.some((t) => t.id === id && unsettled(t).length > 0));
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
	/** It was completed without a hand-over. */
	| "closed"
	/** To hand over: the list already knows something later. */
	| "stale";
export interface Refusal { ok: false; code: RefusalCode; refusal: string; movedTo?: string }
export interface TodoReply { ok: true; changed: boolean; id: number; uid?: string; status: Task["status"] }
interface Row { id: number; uid?: string }
export interface HandOverReply extends TodoReply { unsettled: string[]; released: Row[] }
export interface SettleReply { ok: true; changed: boolean; cleared: Array<Row & { waitsOn?: string; until?: string }>; released: Row[] }

/** `next` is absent when there is nothing to write. */
export interface Outcome<R> { reply: R | Refusal; next?: TaskState }

export const refusal = (code: RefusalCode, why: string): Refusal => ({ ok: false, code, refusal: why });
const row = (task: Task): Row => ({ id: task.id, ...(task.uid !== undefined && { uid: task.uid }) });
const replyOf = (task: Task, changed: boolean): TodoReply => ({ ok: true, changed, ...row(task), status: task.status });
const replaceTask = (state: TaskState, task: Task): TaskState => ({ ...state, tasks: state.tasks.map((t) => (t.id === task.id ? task : t)) });
const kept = (task: Task): Outcome<TodoReply> => ({ reply: replyOf(task, false) });

/** By uid only: after a `clear`, a local id names another todo. */
function find(state: TaskState, item: string): Task | Refusal {
	const task = state.tasks.find((t) => t.uid === item);
	if (task?.moved) return { ...refusal("moved", `#${task.id} was moved to session ${task.moved.to}`), movedTo: task.moved.to };
	return task && task.status !== "deleted" ? task : refusal("unknown", `no todo ${item} on this branch${task ? ": it was deleted" : ""}`);
}

/** The tasks that nothing keeps from going on in `after`, and something did in `before`. */
function released(before: readonly Task[], after: readonly Task[]): Row[] {
	const free = (task: Task, tasks: readonly Task[]) =>
		isOpen(task) && !Object.keys(waitParts(task)).length && !task.blockedBy?.some((id) => tasks.some((t) => t.id === id && (isOpen(t) || unsettled(t).length > 0)));
	return after.filter((task, i) => free(task, after) && !free(before[i], before)).map(row);
}

const closed = (task: Task) => ({ reply: refusal("closed", `#${task.id} was completed without a hand-over`) });

/** `task` with neither a hand-over nor a wait: a receipt and a return both end what was there. */
function bare({ handedOver: _over, metadata: before, ...rest }: Task): Task {
	const metadata = withoutWait(before);
	return { ...rest, ...(metadata && { metadata }) };
}

/** The todo keeps every return and landing, and `at` orders the trips, so it ends the same in whatever order they and the receipts arrive. */
export function handOver(state: TaskState, input: { item: string; links: string[]; receipt: string; line: string; at: string }): Outcome<HandOverReply> {
	const task = find(state, input.item);
	if ("ok" in task) return { reply: task };
	const { links, receipt, line, at } = input;
	const current = handedOver(task);
	if (!current && !isOpen(task)) return closed(task);
	if (current && at <= current.at) return sameLinks(linksOf(current.to) ?? [], links) ? { reply: { ...replyOf(task, false), unsettled: unsettled(task), released: [] } }
		: { reply: refusal("stale", `#${task.id} was already handed over to ${current.to} at ${current.at}`) };
	const back = task.returned?.find((r) => at <= r.at);
	if (back) return { reply: refusal("stale", `${back.link} came back to #${task.id} after this receipt of ${at}`) };
	const sent: Task = { ...bare(task), status: "completed", handedOver: { to: links.join(" "), receipt, line, at } };
	const next = replaceTask(state, sent);
	return { reply: { ...replyOf(sent, true), unsettled: unsettled(sent), released: released(state.tasks, next.tasks) }, next };
}

export function reopen(state: TaskState, input: { item: string; link: string; reason: string; at: string }): Outcome<TodoReply> {
	const task = find(state, input.item);
	if ("ok" in task) return { reply: task };
	const { link, reason, at } = input;
	const current = handedOver(task);
	if (!current && !isOpen(task)) return closed(task);
	if (knows(task.returned, link, at)) return kept(task);
	const noted: Task = { ...withLandings(task, link, at), returned: [...(task.returned ?? []), { link, reason, at }] };
	// A return dated before the hand-over changes nothing now, but must still refuse a receipt that is on its way. The time alone decides: a link that `to` does not name may have a receipt on its way too.
	const back: Task = current && at < current.at ? noted : { ...bare(noted), status: "in_progress" };
	return { reply: replyOf(back, true), next: replaceTask(state, back) };
}

/** The link of origin is the identity: a todo made from it, even one deleted since, is never made again. */
export function followUp(state: TaskState, input: { links: string[]; subject: string; lines: string[]; uid: string }): Outcome<TodoReply> {
	const made = state.tasks.find((t) => t.source !== undefined && sameLinks(linksOf(t.source) ?? [], input.links));
	if (made) return kept(made);
	const task: Task = { id: state.nextId, uid: input.uid, subject: input.subject, status: "pending", description: input.lines.map((text) => `- ${text}`).join("\n"), source: input.links.join(" ") };
	return { reply: replyOf(task, true), next: { ...state, tasks: [...state.tasks, task], nextId: state.nextId + 1 } };
}

/**
 * What `link` stood for has happened: drop it from every open wait, and record it on the todos handed over to it, whose dependents may
 * then start. The todo it belongs to, `item`, records it in any case, because its receipt may still be on its way.
 */
export function settle(state: TaskState, input: { item?: string; link: string; line: string; at: string }): Outcome<SettleReply> {
	const { item, link, line, at } = input;
	const owner = item === undefined ? undefined : find(state, item);
	if (owner && "ok" in owner) return { reply: owner };
	const cleared: SettleReply["cleared"] = [];
	const tasks = state.tasks.map((task): Task => {
		const waitsOn = isOpen(task) ? task.metadata?.waitsOn : undefined;
		const waits = holdsLink(linksOf(waitsOn) ?? [], link);
		const to = linksOf(handedOver(task)?.to) ?? [];
		const carries = holdsLink(to, link) || (task === owner && (isOpen(task) || to.length > 0));
		if (!(waits || carries) || knows(task.returned, link, at)) return task;
		const next = knows(task.settled, link, at) ? task : withLandings(task, link, at, [{ link, line, at }]);
		if (!waits) return next;
		const left = (waitsOn as string).trim().split(/\s+/).filter((token) => !sameLink(spell(token), link)).join(" ");
		const { metadata: before, ...rest } = next;
		const { waitsOn: _done, ...others } = before!;
		const metadata = { ...others, ...(left && { waitsOn: left }) };
		cleared.push({ ...row(task), ...(left && { waitsOn: left }), ...(typeof others.until === "string" && { until: others.until }) });
		return { ...rest, ...(Object.keys(metadata).length && { metadata }) };
	});
	if (tasks.every((task, i) => task === state.tasks[i])) return { reply: { ok: true, changed: false, cleared: [], released: [] } };
	return { reply: { ok: true, changed: true, cleared, released: released(state.tasks, tasks) }, next: { ...state, tasks } };
}

const CARD = /^(?:(?:card|wait):)?(?:[^\s/]+\/)?W\d+$/;
/** The boss answered a wait card elsewhere: his words go on the todo that waited for them, and the wait on that card ends. Prose around a card may name more to wait on, so it stays. */
export function answerWait(state: TaskState, input: { item: string; workspace: string; card: string; answer: { text: string; at: string; where?: string } }): Outcome<TodoReply> {
	const { workspace, card, answer } = input, key = `${workspace}/${card}`;
	const task = find(state, input.item);
	if ("ok" in task) return { reply: task };
	const { waitsOn, ...others } = task.metadata ?? {};
	const answers = (others.waitAnswers ?? {}) as Record<string, { at: string }>;
	if (answers[key] && answer.at <= answers[key].at) return kept(task);
	const names = new Set([key, card].flatMap((name) => [name, `card:${name}`, `wait:${name}`]));
	const words = typeof waitsOn === "string" && isOpen(task) ? waitsOn.trim().split(/\s+/) : [];
	const left = words.every((word) => CARD.test(word) || linksOf(word)) ? words.filter((word) => !names.has(word)).join(" ") : waitsOn;
	const next = { ...task, metadata: { ...others, ...(left ? { waitsOn: left } : {}), waitAnswers: { ...answers, [key]: answer } } };
	return { reply: replyOf(next, true), next: replaceTask(state, next) };
}

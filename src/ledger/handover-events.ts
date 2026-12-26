/**
 * Writes for the extension that carries a todo's work away and back (CONTRACT.md, "Hand a todo over"): `todo:hand-over`,
 * `todo:reopen`, `todo:follow-up` and `todo:settle`; and `todo:wait-answer`, the boss's answer to a wait card. Each records something that already happened, so change guards and namespace
 * validators are not asked, no check is judged, and a repeat writes nothing.
 */
import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { answerWait, followUp, handOver, linksOf, type Outcome, type Refusal, refusal, reopen, settle, type SettleReply, type TodoReply } from "../state/handover.ts";
import { listOnBranch } from "../state/replay.ts";
import { withSessionLock } from "../state/session-lock.ts";
import { EVIDENCE_FUTURE_TOLERANCE_MS, newUid } from "../state/state-reducer.ts";
import type { TaskState } from "../state/state.ts";
import { listGeneration, sid } from "../state/store.ts";
import { untilTime } from "../state/wait-mark.ts";
import { CONTRACT_VERSION } from "./contract.ts";
import { blockedWrite, writeNow } from "./finish-call.ts";
import { runningGuard } from "./guards.ts";
import { dropRollups, writeRollup } from "./rollup.ts";
import { TransferJournal } from "./transfer-journal.ts";
import type { TransferWriters } from "./transfer-writers.ts";

export type HandoverReply = TodoReply | Refusal;
type Reply = HandoverReply | SettleReply;
type Step = (state: TaskState) => Outcome<TodoReply> | Outcome<SettleReply>;
type Request = Record<string, unknown>;

class Invalid extends Error {}

const MAX_TEXT = 500, MAX_ANSWER = 4000;
/** Text for a reader. A long or many-lined reason is cut, never refused: a return must not be lost over it. */
function line(req: Record<string, unknown>, key: string): string {
	const value = req[key];
	const text = typeof value === "string" ? Array.from(value.replace(/\s+/g, " ").trim()) : [];
	if (!text.length) throw new Invalid(`${key} must be a non-empty string`);
	return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1).join("")}…` : text.join("");
}

const ZONED = /T.*(?:Z|[+-]\d\d:?\d\d)$/;
/** When it happened. A repeat is told from a new trip by this, so it is the sender's time and never the time of the call. */
function instant(req: Request): string {
	const time = typeof req.at === "string" && ZONED.test(req.at) ? untilTime(req.at) : Number.NaN;
	if (Number.isNaN(time)) throw new Invalid("at must be an ISO 8601 time with its zone");
	// The sender's clock is ahead, or this one is behind: the same request is good later.
	if (time > Date.now() + EVIDENCE_FUTURE_TOLERANCE_MS) throw new Error(`at ${req.at} is in the future on this machine; ask again later`);
	return new Date(time).toISOString();
}

function links(req: Request, key: string): string[] {
	const found = linksOf(req[key]);
	if (!found) throw new Invalid(`${key} must be links such as car:<sha>, and nothing else`);
	return found;
}
function oneLink(req: Request): string {
	const [link, ...more] = links(req, "link");
	if (more.length) throw new Invalid("link must be one link");
	return link;
}

/** Read each request whole before its caller regains control. */
const EVENTS: Record<string, (req: Request) => Step> = {
	"todo:hand-over": (req) => {
		const input = { item: line(req, "item"), links: links(req, "to"), receipt: line(req, "receipt"), line: line(req, "line"), at: instant(req) };
		return (state) => handOver(state, input);
	},
	"todo:reopen": (req) => {
		const input = { item: line(req, "item"), link: oneLink(req), reason: line(req, "reason"), at: instant(req) };
		return (state) => reopen(state, input);
	},
	"todo:follow-up": (req) => {
		const given = Array.isArray(req.lines) && req.lines.length ? req.lines : [undefined];
		const input = { links: links(req, "link"), subject: line(req, "subject"), lines: given.map((lines) => line({ lines }, "lines")), uid: newUid() };
		return (state) => followUp(state, input);
	},
	"todo:settle": (req) => {
		const input = { ...(req.item !== undefined && { item: line(req, "item") }), link: oneLink(req), line: line(req, "line"), at: instant(req) };
		return (state) => settle(state, input);
	},
	"todo:wait-answer": (req) => {
		const { text, at, where } = (req.answer ?? {}) as Request;
		// His words as he wrote them, line breaks included.
		const words = typeof text === "string" ? Array.from(text.trim()) : [];
		if (!words.length) throw new Invalid("answer.text must be a non-empty string");
		const input = {
			item: line(req, "item"), workspace: line(req, "workspace"), card: line(req, "card"),
			answer: { text: words.length > MAX_ANSWER ? `${words.slice(0, MAX_ANSWER - 1).join("")}…` : words.join(""), at: instant({ at }), ...(where !== undefined && { where: line({ where }, "where") }) },
		};
		return (state) => answerWait(state, input);
	},
};

/** `redraw` shows a write at once: it comes with no tool call or turn, so nothing else would refresh the panel of an idle session. */
export function registerHandoverEvents(pi: ExtensionAPI, writers: TransferWriters, redraw: () => void): void {
	let active: { ctx: ExtensionContext; id: string } | undefined;
	pi.on("session_start", (_event, ctx) => {
		active = undefined;
		try { active = { ctx, id: sid(ctx) }; } catch { /* A stale context cannot answer. */ }
	});
	pi.on("session_shutdown", () => { active = undefined; });

	for (const [event, read] of Object.entries(EVENTS)) pi.events.on(event, (payload) => {
		const session = active;
		if (!session?.id || !payload || typeof payload !== "object" || Array.isArray(payload)) return;
		const req = payload as Request;
		const { ctx, id } = session;
		try {
			if (req.v !== CONTRACT_VERSION || req.sessionId !== id || req.out !== undefined || sid(ctx) !== id || !listGeneration(id)) return;
			const { promise, resolve } = Promise.withResolvers<Reply>();
			if (!Reflect.set(req, "out", promise) || Reflect.get(req, "out") !== promise) return;
			resolve(answer(ctx, id, () => active === session && sid(ctx) === id, () => read(req)));
		} catch { /* A replaced session or an unwritable reply slot must not start a write. */ }
	});

	async function answer(ctx: ExtensionContext, id: string, current: () => boolean, read: () => Step): Promise<Reply> {
		try {
			const step = read();
			const guard = runningGuard(id);
			if (guard !== undefined) return refusal("blocked", `asked from inside guard ${guard}`);
			return await withSessionLock(id, async () => {
				if (!current()) return refusal("blocked", "the session ended first");
				const held = blockedWrite(id);
				if (held) return refusal("blocked", held);
				// Nobody typed this write, so an idle second pi on the same file must not fork the branch of the one in use, even after that
				// one has gone: what this pi remembers must end where the file does. A journal not yet written has only a claim to check.
				const journal = ctx.sessionManager.getSessionFile?.();
				if (journal && existsSync(journal)) new TransferJournal(ctx.sessionManager, writers).checkCurrent();
				else if (journal) writers.claim(id, journal);
				const before = listOnBranch(ctx);
				const { reply, next } = step(before);
				if (!next) return reply;
				const known = new Set(before.tasks);
				const published = writeNow(pi, ctx, before, next, next.tasks.filter((task) => !known.has(task)));
				dropRollups(id, before, next);
				await published;
				await writeRollup(id);
				redraw();
				return reply;
			});
		} catch (error) {
			return refusal(error instanceof Invalid ? "invalid" : "blocked", error instanceof Error ? error.message : String(error));
		}
	}
}

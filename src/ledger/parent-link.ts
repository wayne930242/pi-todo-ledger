/**
 * The child's link to the todo it was launched on (CONTRACT.md, Nested ledger). At a launch or resume with `item`, pi-straw-boss sets
 * `PI_SUBAGENT_PARENT_ITEM` (the parent todo's uid; `<session8>#<id>` is accepted too) and `PI_SUBAGENT_PARENT_SESSION` (the absolute path
 * of the parent's session file) beside `PI_SUBAGENT_SESSION`, the child's own file. At session start the child's ledger writes
 * `parent: { session, item }` once on its snapshot; it is the only writer. A later start with the same values keeps it, a different one
 * is refused with a note, and one variable alone links nothing. The parent item itself is read from the parent's file when needed,
 * never copied.
 */

import { isAbsolute, resolve } from "node:path";
import type { ParentLink, TaskState } from "../state/state.ts";
import { sanitizeTerminalText } from "../tool/sanitize.ts";
import type { Task } from "../tool/types.ts";
import { latestSnapshot } from "./session-tail.ts";

export const PARENT_ITEM_ENV = "PI_SUBAGENT_PARENT_ITEM";
export const PARENT_SESSION_ENV = "PI_SUBAGENT_PARENT_SESSION";
export const OWN_SESSION_ENV = "PI_SUBAGENT_SESSION";
export const RUN_ENV = "PI_SUBAGENT_ID";

const UID = /^t_[a-z2-7]{10}$/;
const LOCAL = /^([a-f0-9]{8})#([1-9]\d*)$/i;

/** What the launch variables say about this session: a link, a note why they link nothing, or nothing at all. */
export interface LaunchLink {
	link?: ParentLink;
	note?: string;
}

/**
 * The parent link the launch variables in `env` give the session whose file is `ownFile`. They belong to this session only when it has
 * a file and `PI_SUBAGENT_SESSION`, when set, names that file: another session in the same process is not the launched child.
 */
export function launchLink(env: NodeJS.ProcessEnv, ownFile: string | undefined): LaunchLink {
	if (!ownFile) return {};
	const own = env[OWN_SESSION_ENV]?.trim();
	if (own && resolve(own) !== resolve(ownFile)) return {};
	const item = env[PARENT_ITEM_ENV]?.trim() || undefined;
	const session = env[PARENT_SESSION_ENV]?.trim() || undefined;
	if (!item && !session) return {};
	if (!item || !session) {
		const [set, unset] = item ? [PARENT_ITEM_ENV, PARENT_SESSION_ENV] : [PARENT_SESSION_ENV, PARENT_ITEM_ENV];
		return { note: `${set} is set without ${unset}, so this list links to no parent todo` };
	}
	if (!UID.test(item) && !LOCAL.test(item)) return { note: `${PARENT_ITEM_ENV} "${item}" is no todo uid or <session8>#<id>, so this list links to no parent todo` };
	if (!isAbsolute(session)) return { note: `${PARENT_SESSION_ENV} "${session}" is no absolute path, so this list links to no parent todo` };
	return { link: { session: resolve(session), item } };
}

const sameLink = (a: ParentLink, b: ParentLink) => a.item === b.item && resolve(a.session) === resolve(b.session);

/**
 * How `state` takes the launch's link: the state to write (when it gains its first link), and a note when the launch named another
 * parent than the one it keeps.
 */
export function takeLink(state: TaskState, launch: LaunchLink): { write?: TaskState; note?: string } {
	if (!launch.link) return launch.note ? { note: launch.note } : {};
	if (!state.parent) return { write: { ...state, parent: launch.link } };
	if (sameLink(state.parent, launch.link)) return {};
	return { note: `this list keeps its parent ${state.parent.item} in ${state.parent.session}; the launch named ${launch.link.item} in ${launch.link.session}, which is refused` };
}

/** Notes on the launch variables, per session, shown on the child's list and get. */
const notes = new Map<string, string>();
export const setLinkNote = (session: string, note: string | undefined) => (note ? notes.set(session, sanitizeTerminalText(note)) : notes.delete(session));
export const linkNote = (session: string) => notes.get(session);

/** The parent item as the parent's session file holds it now (its newest snapshot), or why it cannot be read. */
export function parentTask(link: ParentLink): { task: Task } | { why: string } {
	const snapshot = latestSnapshot(link.session);
	if (!snapshot) return { why: `${link.session} holds no todo list that can be read` };
	const local = LOCAL.exec(link.item);
	if (local && snapshot.sessionId && snapshot.sessionId.slice(0, 8).toLowerCase() !== local[1].toLowerCase()) {
		return { why: `${link.item} names another session than ${link.session}` };
	}
	const task = snapshot.tasks.find((t) => (local ? t.id === Number(local[2]) : t.uid === link.item));
	return task ? { task } : { why: `${link.session} holds no todo ${link.item}` };
}

/** The parent todo's uid, which keys its rollup directory: the link's item, or the uid of the todo `<session8>#<id>` names. */
export function parentUid(link: ParentLink): string | undefined {
	if (UID.test(link.item)) return link.item;
	const found = parentTask(link);
	return "task" in found && typeof found.task.uid === "string" ? found.task.uid : undefined;
}

/** The open bound parent item, for the witness recorder; `undefined` when it is closed or cannot be read. */
export function openParentTask(link: ParentLink | undefined): Task | undefined {
	if (!link) return undefined;
	const found = parentTask(link);
	return "task" in found && (found.task.status === "pending" || found.task.status === "in_progress") ? found.task : undefined;
}

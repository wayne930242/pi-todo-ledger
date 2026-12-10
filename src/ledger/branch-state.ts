/**
 * The binding record for cleanup (spec 2026-12-10-todo-anchor, Boss decision 5; CONTRACT.md, Branch state and cleanup): the state of a
 * bound todo's branch, unpushed, pushed, merged into its base, or deleted, shown on `list` and `get`. It is read lazily, when one of those
 * calls or sb's wrap asks, and cached, never on a render; each git command keeps the five-second limit (git-branch.ts). sb's wrap asks
 * with `todo:branches` and gets, per bound todo, the exact lines that clean up a merged branch: no force forms, and none for a branch
 * that is not merged or a todo still open.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getState, sessionIds } from "../state/store.ts";
import { sanitizeTerminalText } from "../tool/sanitize.ts";
import type { Task, TaskStatus } from "../tool/types.ts";
import { baseOf, type CheckoutRead, commitOf, contains, GitReadError, mapLimited, pathIdentity, readCheckout, unreadableRepo, upstreamOf } from "./git-branch.ts";
import { type BoundBranch, boundBranchOf } from "./head-evidence.ts";

export const BRANCHES_EVENT = "todo:branches";

export type BranchState = "unpushed" | "pushed" | "merged" | "deleted";

/** What one read of a binding's branch found. */
export interface BranchRead {
	state?: BranchState;
	/** The branch's head, `null` once it is deleted or could not be read. */
	head: string | null;
	/** The base it is judged merged into, as the binding or the repository names it. */
	base?: string;
	/** Why the branch could not be read; then `state` is absent. */
	error?: string;
	/** When it was read, in ms since the epoch. */
	at: number;
}

/** How long a read serves `list` and `get` before the next one reads git again. */
export const BRANCH_STATE_TTL_MS = 60_000;

const cache = new Map<string, BranchRead>();
const pending = new Map<string, Promise<BranchRead>>();
const keyOf = (b: BoundBranch) => [b.repo, b.ref, b.base ?? ""].join("\0");

/** Read `binding`'s branch: deleted, else merged into its base, else pushed (its upstream, or origin's branch, holds the head), else unpushed. */
async function readBranch(binding: BoundBranch): Promise<BranchRead> {
	const at = Date.now();
	try {
		const unreadable = await unreadableRepo(binding.repo);
		if (unreadable) return { head: null, error: unreadable, at };
		const head = await commitOf(binding.repo, `refs/heads/${binding.ref}`);
		const base = await baseOf(binding);
		if (!head) return { state: "deleted", head: null, base: base.name, at };
		if (base.sha && (await contains(binding.repo, head, base.sha))) return { state: "merged", head, base: base.name, at };
		const upstream = (await upstreamOf(binding.repo, binding.ref)) ?? `refs/remotes/origin/${binding.ref}`;
		const remote = await commitOf(binding.repo, upstream);
		const pushed = !!remote && (remote === head || (await contains(binding.repo, head, remote)));
		return { state: pushed ? "pushed" : "unpushed", head, base: base.name, at };
	} catch (error) {
		if (!(error instanceof GitReadError)) throw error;
		return { head: null, error: error.message, at };
	}
}

/** `binding`'s branch state: the cached read while it is younger than the limit, else a new one. `fresh` always reads git. */
export function branchOf(binding: BoundBranch, fresh = false): Promise<BranchRead> {
	const key = keyOf(binding);
	const known = cache.get(key);
	if (!fresh && known && Date.now() - known.at < BRANCH_STATE_TTL_MS) return Promise.resolve(known);
	const running = pending.get(key);
	if (running) return running;
	const read = readBranch(binding)
		.then((r) => {
			cache.set(key, r);
			return r;
		})
		.finally(() => pending.delete(key));
	pending.set(key, read);
	return read;
}

/** `text` as one POSIX shell word. */
const q = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;

const branchIdentity = (binding: BoundBranch) => `${pathIdentity(binding.repo)}\0${binding.ref}`;

/** All open bindings in this process, even when the caller asks to see only one session. */
function openBindings() {
	const branches = new Set<string>();
	const worktrees = new Set<string>();
	for (const session of sessionIds()) {
		for (const task of getState(session).tasks) {
			if (task.status !== "pending" && task.status !== "in_progress") continue;
			const binding = boundBranchOf(task);
			if (!binding) continue;
			branches.add(branchIdentity(binding));
			if (binding.worktree) worktrees.add(pathIdentity(binding.worktree));
		}
	}
	return { branches, worktrees };
}

// A refreshed or expired branch has a new BranchRead, so its checkout results expire with it.
const checkouts = new WeakMap<BranchRead, Map<string, CheckoutRead>>();

async function cleanupRead(task: Task, binding: BoundBranch, fresh = false) {
	const read = await branchOf(binding, fresh);
	if (task.status !== "completed" || read.state !== "merged" || !binding.worktree) return { read, onBranch: false };
	let byPath = checkouts.get(read);
	if (!byPath) checkouts.set(read, byPath = new Map());
	const path = pathIdentity(binding.worktree);
	let checkout = byPath.get(path);
	if (!checkout?.reusable()) {
		checkout = await readCheckout(path, binding.ref);
		byPath.set(path, checkout);
	}
	return { read, onBranch: checkout.onBranch };
}

/** Check the live bindings after the git reads; sharing only the path does not reserve the old branch. */
function cleanupLines(task: Task, binding: BoundBranch, { read, onBranch }: Awaited<ReturnType<typeof cleanupRead>>, open: ReturnType<typeof openBindings>): string[] {
	if (read.state !== "merged" || task.status !== "completed" || open.branches.has(branchIdentity(binding))) return [];
	const lines: string[] = [];
	if (onBranch && binding.worktree && !open.worktrees.has(pathIdentity(binding.worktree))) lines.push(`git -C ${q(binding.repo)} worktree remove ${q(binding.worktree)}`);
	lines.push(`git -C ${q(binding.repo)} branch -d ${q(binding.ref)}`);
	return lines;
}

/** The one line `list` and `get` show for a bound todo's branch. */
export function branchLabel(binding: BoundBranch, read: BranchRead): string {
	const ref = sanitizeTerminalText(binding.ref);
	if (read.error) return `branch: ${ref}: ${sanitizeTerminalText(read.error)}`;
	const at = read.head ? ` @ ${read.head.slice(0, 7)}` : "";
	if (read.state === "merged") return `branch: ${ref} merged into ${sanitizeTerminalText(read.base ?? "its base")}${at}`;
	return `branch: ${ref} ${read.state}${at}`;
}

/** Per bound, non-deleted task of `tasks`, its branch line, read lazily (branchOf). */
export async function branchLabels(tasks: readonly Task[]): Promise<Map<number, string>> {
	const bound = tasks.flatMap((t) => {
		const binding = t.status === "deleted" ? undefined : boundBranchOf(t);
		return binding ? [{ t, binding }] : [];
	});
	const reads = await mapLimited(bound, ({ binding }) => branchOf(binding));
	return new Map(bound.map(({ t, binding }, i) => [t.id, branchLabel(binding, reads[i])]));
}

/** `get`'s lines for a bound todo: its branch line, and its cleanup lines when it has any. */
export async function branchView(task: Task): Promise<string | undefined> {
	const binding = task.status === "deleted" ? undefined : boundBranchOf(task);
	if (!binding) return undefined;
	const state = await cleanupRead(task, binding);
	return [`  ${branchLabel(binding, state.read)}`, ...cleanupLines(task, binding, state, openBindings()).map((line) => `    cleanup: ${sanitizeTerminalText(line)}`)].join("\n");
}

/** One bound todo in the reply to `todo:branches`. */
export interface BranchEntry {
	session: string;
	id: number;
	uid?: string;
	subject: string;
	status: TaskStatus;
	repo: string;
	ref: string;
	worktree?: string;
	base?: string;
	state?: BranchState;
	head: string | null;
	error?: string;
	/** The exact lines that clean up the branch; empty unless it is merged and its todo completed. */
	cleanup: string[];
}

async function report(sessions: readonly string[], fresh: boolean): Promise<{ branches: BranchEntry[] }> {
	const found = sessions.flatMap((session) => {
		const tasks = getState(session).tasks;
		return tasks.flatMap((task) => {
			const binding = task.status === "deleted" ? undefined : boundBranchOf(task);
			return binding ? [{ session, task, binding }] : [];
		});
	});
	const reads = await mapLimited(found, ({ task, binding }) => cleanupRead(task, binding, fresh));
	const open = openBindings();
	return {
		branches: found.map(({ session, task, binding }, i): BranchEntry => {
			const { read } = reads[i];
			return {
				session,
				id: task.id,
				...(typeof task.uid === "string" ? { uid: task.uid } : {}),
				subject: task.subject,
				status: task.status,
				repo: binding.repo,
				ref: binding.ref,
				...(binding.worktree ? { worktree: binding.worktree } : {}),
				...(read.base ? { base: read.base } : {}),
				...(read.state ? { state: read.state } : {}),
				head: read.head,
				...(read.error ? { error: read.error } : {}),
				cleanup: cleanupLines(task, binding, reads[i], open),
			};
		}),
	};
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/**
 * `todo:branches` (a reply slot): `{ v: 1, session?, fresh?, out? }`. The handler sets `out` synchronously to a promise of
 * `{ branches: BranchEntry[] }`, the bound todos of `session` (every list this process holds when absent). `fresh: true` reads git
 * again instead of serving a cached read.
 */
export function registerBranchProbe(pi: ExtensionAPI): void {
	pi.events.on(BRANCHES_EVENT, (request) => {
		if (!isRecord(request) || request.v !== 1 || request.out !== undefined) return;
		const sessions = typeof request.session === "string" ? [request.session] : sessionIds();
		request.out = report(sessions, request.fresh === true);
	});
}

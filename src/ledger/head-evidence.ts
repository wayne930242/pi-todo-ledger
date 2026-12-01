/**
 * Head evidence: a todo bound to a branch (`metadata.boundBranch`) completes only on passing evidence for that branch's current head,
 * or once the branch is merged into its base. The ledger owns the namespace and checks it before the change guards; the git reads
 * live in git-branch.ts.
 */

import { isAbsolute } from "node:path";
import type { Op } from "../state/state-reducer.ts";
import type { TaskState } from "../state/state.ts";
import { sanitizeTerminalText } from "../tool/sanitize.ts";
import type { Task } from "../tool/types.ts";
import type { NamespaceValidator } from "./contract.ts";
import { baseOf, commitOf, contains, unreadableRepo } from "./git-branch.ts";

export const BOUND_BRANCH = "boundBranch";

export interface BoundBranch {
	/** A path in the repository: its git directory (what a launch records) or any checkout of it. */
	repo: string;
	/** The branch name, as `git branch` shows it. */
	ref: string;
	/** The branch it merges into; without one, `origin/HEAD`, else `main`, else `master`. */
	base?: string;
	/** The worktree the launch ran in, for readers; the check does not need it. */
	worktree?: string;
	/** The branch's head when a launch bound it: commits after it are the branch's own work. A binding made by hand has none. */
	start?: string;
}

const FIELDS = ["repo", "ref", "base", "worktree", "start"];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A branch or revision name git takes as one argument: no leading `-`, no whitespace, none of git's revision syntax. */
const revName = (value: unknown): value is string =>
	typeof value === "string" && /^[^-\s~^:?*[\\][^\s~^:?*[\\]*$/.test(value) && !value.includes("..") && !value.includes("@{");

const absolute = (value: unknown): value is string => typeof value === "string" && value.trim() === value && value.length > 0 && isAbsolute(value);

/** Why `value` is no `metadata.boundBranch`, or `undefined` when it is one. */
export function boundBranchError(value: unknown): string | undefined {
	if (!isRecord(value)) return "must be an object { repo, ref, base?, worktree?, start? }";
	const extra = Object.keys(value).filter((k) => !FIELDS.includes(k));
	if (extra.length) return `unknown field ${extra.map((k) => `"${k}"`).join(", ")} (known: ${FIELDS.join(", ")})`;
	if (!absolute(value.repo)) return "repo must be an absolute path in the repository";
	if (!revName(value.ref)) return "ref must be a branch name";
	if (value.base !== undefined && !revName(value.base)) return "base must be a branch name when present";
	if (value.worktree !== undefined && !absolute(value.worktree)) return "worktree must be an absolute path when present";
	if (value.start !== undefined && !(typeof value.start === "string" && /^[0-9a-f]{40,64}$/.test(value.start))) return "start must be a full commit sha when present";
	return undefined;
}

/** Accepts a valid binding and the removal of the key; whether an open todo may lose its binding is judged with the list (below). */
export const validateBoundBranch: NamespaceValidator = (value) => (value === undefined ? undefined : boundBranchError(value));

export function boundBranchOf(task: Task | undefined): BoundBranch | undefined {
	const value = task?.metadata?.[BOUND_BRANCH];
	return boundBranchError(value) === undefined ? (value as BoundBranch) : undefined;
}

/** Evidence shas that can name a commit: seven to 64 hex digits, compared in lower case. */
const SHA = /^[0-9a-f]{7,64}$/;

function passingShas(task: Task): string[] {
	const shas = (task.evidence ?? []).filter((e) => e.result === "pass" && typeof e.sha === "string").map((e) => e.sha!.trim().toLowerCase());
	return [...new Set(shas.filter((sha) => SHA.test(sha)))];
}

const MAX_LISTED = 5;
const listed = (shas: string[]) => shas.slice(0, MAX_LISTED).join(", ") + (shas.length > MAX_LISTED ? ` and ${shas.length - MAX_LISTED} more` : "");

/** Why bound `task` may not complete, or `undefined` when it may. */
async function judge(task: Task, binding: BoundBranch): Promise<string | undefined> {
	const who = `#${task.id} "${task.subject}"`;
	const branch = `branch ${binding.ref} in ${binding.repo}`;
	const unreadable = await unreadableRepo(binding.repo);
	if (unreadable) {
		return `${who} cannot complete: its bound ${branch} cannot be read: ${unreadable}. Restore the repository, or rebind metadata.boundBranch to where the branch lives.`;
	}
	const shas = passingShas(task);
	const head = await commitOf(binding.repo, `refs/heads/${binding.ref}`);
	const base = await baseOf(binding.repo, binding.base);
	const baseWords = binding.base === undefined ? "no base branch (origin/HEAD, main or master)" : `no base ${binding.base}`;
	if (head) {
		if (shas.some((sha) => head.startsWith(sha))) return undefined;
		// Merged: the branch moved past where its launch started, and the base holds its head. A hand-made binding has no start.
		if (binding.start && head !== binding.start && base && (await contains(binding.repo, head, base.sha))) return undefined;
		const seen = shas.length ? `Its passing evidence names other commits: ${listed(shas)}.` : "It has no passing evidence on that commit.";
		const merged = !binding.start || head === binding.start ? "" : base ? ` The branch is not merged into ${base.name}.` : "";
		const anchor = task.anchor ? `the anchor (${task.anchor})` : "the anchor";
		return `${who} is bound to ${branch}, whose head is ${head}. ${seen}${merged} Run ${anchor} on ${head} and record it as evidence { sha: "${head}", result: "pass" }, in the update that completes the todo or before it.`;
	}
	for (const sha of base ? shas : []) {
		if (await contains(binding.repo, sha, base!.sha)) return undefined;
	}
	const why = !base
		? `the repository has ${baseWords} to show it merged`
		: shas.length
			? `none of the commits its passing evidence names (${listed(shas)}) is in ${base.name}`
			: `it has no passing evidence to show its work is in ${base.name}`;
	return `${who} cannot complete: its bound ${branch} no longer exists, and ${why}. If the branch was merged, record passing evidence on its last head; otherwise restore the branch.`;
}

/**
 * Why a call may not commit under the head-evidence rule, or `undefined`. Only an `update` is judged: one that completes a bound todo,
 * and one that removes the binding of an open todo (deleting it, or unbinding it once completed, stays allowed). The binding judged is
 * the one the todo has after the call, so a call may rebind and complete at once.
 */
export async function headEvidenceRefusal(op: Op, before: TaskState, after: TaskState): Promise<string | undefined> {
	if (op.kind !== "update" || !op.changed) return undefined;
	const prev = before.tasks.find((t) => t.id === op.id);
	const next = after.tasks.find((t) => t.id === op.id);
	if (!prev || !next) return undefined;
	const open = prev.status === "pending" || prev.status === "in_progress";
	if (open && next.status !== "deleted" && prev.metadata?.[BOUND_BRANCH] !== undefined && next.metadata?.[BOUND_BRANCH] === undefined) {
		return `#${next.id} is bound to a branch and still open: its binding (metadata.boundBranch) stays until it completes; rebind it to another branch, or delete the todo.`;
	}
	if (op.fromStatus === "completed" || op.toStatus !== "completed") return undefined;
	const binding = boundBranchOf(next);
	const reason = binding ? await judge(next, binding) : undefined;
	return reason && sanitizeTerminalText(reason);
}

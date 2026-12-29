/**
 * The git reads behind a todo's branch binding (`metadata.boundBranch`, head-evidence.ts): which branch a launch's worktree is on,
 * a branch's head, and whether a commit is in a base. Only the ledger's tool layer calls these; `src/state/` stays git-free.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

/** How long one git command may take: a completion waits on a few of them inside the session's call queue. */
export const GIT_TIMEOUT_MS = 5000;

/**
 * How a git command ended: `ok`; `exit`, git's own answer through its exit code (1 with nothing on stderr is "no such ref" or "not an
 * ancestor"); or `died`, when git gave no answer: it timed out, was killed by a signal, or could not start.
 */
type GitRun = { kind: "ok"; stdout: string } | { kind: "exit"; code: number; stderr: string } | { kind: "died"; why: string };

/** A git read that gave no answer; the check refuses rather than guess what git would have said. */
export class GitReadError extends Error {}

/** How long a read made inside `cachedGitReads` serves the next one there, as a branch state serves `list` and `get`. */
export const GIT_READ_TTL_MS = 60_000;

// Two queries can start in the same clock tick and finish out of order. Only the newest read refreshes the cache.
let readOrder = 0;
const reads = new Map<string, { at: number; order: number; run: Promise<GitRun> }>();
const readScope = new AsyncLocalStorage<{ fresh: boolean | "event"; commits: Map<string, GitRun> }>();
const commitArgs = (rev: string) => ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`];
const readKey = (cwd: string, args: string[]) => [cwd, ...args].join("\0");
const commitSha = (s: string) => /^[0-9a-f]{40,64}$/.test(s);

/**
 * One phase event or query takes one snapshot of its bound refs and starts per repository. Let git handle worktrees and ref
 * formats. Only a complete, ordered set of commit ids can stand in for the individual --verify reads. On a missing ref or
 * any uncertainty, keep the original per-revision lookup and its error handling. Actual completions and witnesses run outside
 * this scope. Only queries use the existing 60-second cache; a fresh query refreshes it, an event neither reads nor writes it.
 */
export async function cachedGitReads<T>(fresh: boolean | "event", fn: () => Promise<T>, bindings: readonly { repo: string; ref: string; start?: string }[] = []): Promise<T> {
	const commits = new Map<string, GitRun>(), groups = new Map<string, Set<string>>();
	const now = Date.now(), order = ++readOrder;
	for (const { repo, ref, start } of bindings) {
		for (const rev of [`refs/heads/${ref}`, start]) {
			if (!rev) continue;
			const known = !fresh && reads.get(readKey(repo, commitArgs(rev)));
			if (known && now - known.at < GIT_READ_TTL_MS) continue;
			if (!groups.has(repo)) groups.set(repo, new Set());
			groups.get(repo)!.add(rev);
		}
	}
	await mapLimited([...groups], async ([repo, group]) => {
		const revs = [...group];
		const args = revs.length === 1 ? commitArgs(revs[0]) : ["rev-parse", "--revs-only", ...revs.map(rev => `${rev}^{commit}`)];
		const batch = await runGit(repo, args).catch(() => undefined);
		if (batch?.kind !== "ok") return;
		const ids = batch.stdout.split("\n");
		if (ids.length !== revs.length || !ids.every(commitSha)) return;
		revs.forEach((rev, i) => commits.set(readKey(repo, commitArgs(rev)), { kind: "ok", stdout: ids[i] }));
	});
	if (fresh !== "event") {
		for (const [key, run] of commits) if ((reads.get(key)?.order ?? 0) < order) reads.set(key, { at: now, order, run: Promise.resolve(run) });
		for (const [key, v] of reads) if (now - v.at >= GIT_READ_TTL_MS) reads.delete(key);
	}
	return readScope.run({ fresh, commits }, fn);
}

function git(cwd: string, args: string[]): Promise<GitRun> {
	const scope = readScope.getStore();
	if (!scope) return runGit(cwd, args);
	const key = readKey(cwd, args);
	const commit = scope.commits.get(key);
	if (commit) return Promise.resolve(commit);
	if (scope.fresh === "event") return runGit(cwd, args);
	const now = Date.now();
	const known = reads.get(key);
	if (!scope.fresh && known && now - known.at < GIT_READ_TTL_MS) return known.run;
	const run = runGit(cwd, args);
	reads.set(key, { at: now, order: ++readOrder, run });
	run.then((r) => {
		if (r.kind === "died" && reads.get(key)?.run === run) reads.delete(key);
	});
	for (const [k, v] of reads) if (now - v.at >= GIT_READ_TTL_MS) reads.delete(k);
	return run;
}

function runGit(cwd: string, args: string[]): Promise<GitRun> {
	return new Promise((resolve) => {
		execFile(
			"git",
			["-C", cwd, ...args],
			{ encoding: "utf8", timeout: GIT_TIMEOUT_MS, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } },
			(error, stdout, stderr) => {
				if (!error) return resolve({ kind: "ok", stdout: String(stdout).trim() });
				const e = error as { code?: unknown; killed?: boolean; signal?: string | null };
				if (e.killed && e.signal) return resolve({ kind: "died", why: `timeout after ${GIT_TIMEOUT_MS} ms` });
				if (e.signal) return resolve({ kind: "died", why: `git was killed by ${e.signal}` });
				if (typeof e.code !== "number") return resolve({ kind: "died", why: `git could not run: ${typeof e.code === "string" ? e.code : error.message}` });
				resolve({ kind: "exit", code: e.code, stderr: String(stderr).trim() });
			},
		);
	});
}

/** `run`, unless git gave no answer: then a `GitReadError` naming the command. */
function answered(run: GitRun, what: string): Exclude<GitRun, { kind: "died" }> {
	if (run.kind === "died") throw new GitReadError(`could not read ${what} (${run.why})`);
	return run;
}

/** Compare recorded paths by their targets, or by normalized absolute path if the target is gone. */
export function pathIdentity(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

/**
 * The branch a child launched into `dir` works on: `{ repo, ref, worktree }` when `dir` is in a linked worktree (not a main checkout)
 * on a named branch, and not the launching session's own checkout (`parentCwd`). `repo` is the repository's shared git directory, so
 * the branch stays readable after the worktree is removed; `start` is the branch's head at launch.
 */
export async function launchBranch(dir: string, parentCwd: string): Promise<{ repo: string; ref: string; worktree: string; start: string } | undefined> {
	if (!existsSync(dir)) return undefined;
	const what = `the branch of ${dir}`;
	const paths = answered(await git(dir, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"]), what);
	if (paths.kind !== "ok") return undefined;
	const [worktree, gitDir, commonDir] = paths.stdout.split("\n");
	if (!worktree || !gitDir || !commonDir || pathIdentity(gitDir) === pathIdentity(commonDir)) return undefined;
	const parent = existsSync(parentCwd) ? answered(await git(parentCwd, ["rev-parse", "--path-format=absolute", "--show-toplevel"]), parentCwd) : undefined;
	if (parent?.kind === "ok" && pathIdentity(parent.stdout) === pathIdentity(worktree)) return undefined;
	const ref = answered(await git(dir, ["symbolic-ref", "--short", "-q", "HEAD"]), what);
	if (ref.kind !== "ok" || !ref.stdout) return undefined;
	const start = await commitOf(dir, "HEAD");
	if (!start) return undefined;
	return { repo: commonDir, ref: ref.stdout, worktree, start };
}

/** The gitfile may be replaced when a worktree path is reused. */
function gitfileStamp(dir: string): string | undefined {
	const st = statSync(join(dir, ".git"), { bigint: true, throwIfNoEntry: false });
	return st && `${st.dev}:${st.ino}:${st.ctimeNs}`;
}

export interface CheckoutRead {
	onBranch: boolean;
	/** A cached positive must not outlive a checkout switch. False means ask git again. */
	reusable(): boolean;
}

/** Ask git for the branch and its HEAD file together. A detached HEAD or failed read never confirms a branch. */
export async function readCheckout(dir: string, ref: string): Promise<CheckoutRead> {
	const no = { onBranch: false, reusable: () => true };
	try {
		const stamp = gitfileStamp(dir);
		const run = await git(dir, ["rev-parse", "--path-format=absolute", "--git-path", "HEAD", "--symbolic-full-name", "HEAD"]);
		if (run.kind !== "ok") return no;
		// The path can contain newlines; the ref on the last line cannot.
		const separator = run.stdout.lastIndexOf("\n");
		const headFile = run.stdout.slice(0, separator), fullRef = run.stdout.slice(separator + 1);
		if (separator < 0 || !isAbsolute(headFile) || fullRef !== `refs/heads/${ref}`) return no;
		const expected = `ref: ${fullRef}\n`;
		return {
			onBranch: true,
			reusable() {
				try {
					if (!stamp || gitfileStamp(dir) !== stamp) return false;
					const st = statSync(headFile, { throwIfNoEntry: false });
					return !!st?.isFile() && st.size === Buffer.byteLength(expected) && readFileSync(headFile, "utf8") === expected;
				} catch { return false; }
			},
		};
	} catch { return no; }
}

/** Why `repo` cannot be read as a git repository, or `undefined` when it can. */
export async function unreadableRepo(repo: string): Promise<string | undefined> {
	if (!existsSync(repo)) return `${repo} does not exist`;
	const run = await git(repo, ["rev-parse", "--git-dir"]);
	if (run.kind === "died") return `could not read ${repo} (${run.why})`;
	return run.kind === "ok" ? undefined : `${repo} is not a readable git repository (${run.stderr.split("\n")[0] || `git exited ${run.code}`})`;
}

/**
 * The full sha of the commit `rev` names in `repo`, or `undefined` when git says it names none (exit 1, nothing on stderr). Any other
 * failure throws a `GitReadError`. `rev` never starts with `-` (validated binding).
 */
export async function commitOf(repo: string, rev: string): Promise<string | undefined> {
	const run = answered(await git(repo, commitArgs(rev)), `${rev} in ${repo}`);
	if (run.kind === "ok" && commitSha(run.stdout)) return run.stdout;
	if (run.kind === "exit" && run.code === 1 && !run.stderr) return undefined;
	throw new GitReadError(`could not read ${rev} in ${repo} (${run.kind === "exit" ? run.stderr.split("\n")[0] || `git exited ${run.code}` : "no commit sha"})`);
}

const BASE_KEY = "pi-todo-ledger.base";

/** A repository-local setting names a branch on origin, not a local branch or a revision expression. */
export async function configuredBase(repo: string, boundRef: string): Promise<string | undefined> {
	const run = answered(await git(repo, ["config", "--local", "--get", BASE_KEY]), `${BASE_KEY} in ${repo}`);
	if (run.kind === "exit") {
		if (run.code === 1 && !run.stderr) return undefined;
		throw new GitReadError(`could not read ${BASE_KEY} in ${repo} (${run.stderr || `git exited ${run.code}`})`);
	}
	const branch = run.stdout;
	const ref = `refs/remotes/origin/${branch}`;
	if (branch === "HEAD" || branch.startsWith("-") || /\s/.test(branch) || answered(await git(repo, ["check-ref-format", ref]), `${BASE_KEY} in ${repo}`).kind !== "ok") {
		throw new GitReadError(`invalid ${BASE_KEY} in ${repo}: expected a branch name on origin, such as develop`);
	}
	if (branch === boundRef) throw new GitReadError(`base ${ref} is the branch itself, so it cannot show ${boundRef} merged`);
	return ref;
}

/** Where a branch with neither an explicit nor a configured base is merged. */
const DEFAULT_BASES = [
	{ ref: "refs/remotes/origin/HEAD", name: "origin/HEAD" },
	{ ref: "refs/heads/main", name: "main" },
	{ ref: "refs/heads/master", name: "master" },
];

/**
 * Keep the attempted base name even when the clone lacks that ref, so the refusal identifies what to fetch.
 * `selfBase: "allow"` keeps a recorded base that names the branch itself, as a launch's rebind check always did; completion refuses it.
 */
export async function baseOf(binding: { repo: string; ref: string; base?: string }, selfBase: "refuse" | "allow" = "refuse"): Promise<{ name: string; sha?: string }> {
	const { repo, ref } = binding;
	const base = binding.base ?? await configuredBase(repo, ref);
	if (selfBase === "refuse" && base && await isBranchItself(repo, base, ref)) {
		throw new GitReadError(`base ${base} is the branch itself, so it cannot show ${ref} merged`);
	}
	for (const candidate of base === undefined ? DEFAULT_BASES : [{ ref: base, name: base }]) {
		const sha = await commitOf(repo, candidate.ref);
		if (sha) return { name: candidate.name, sha };
	}
	return { name: base ?? DEFAULT_BASES.map(({ name }) => name).join(", ") };
}

/** Whether `base` names branch `ref` itself or one of its remote-tracking refs in `repo`. */
async function isBranchItself(repo: string, base: string, ref: string): Promise<boolean> {
	const run = answered(await git(repo, ["rev-parse", "--symbolic-full-name", base]), `base ${base} in ${repo}`);
	const full = run.kind === "ok" ? run.stdout : "";
	return full === `refs/heads/${ref}` || (full.startsWith("refs/remotes/") && full.slice("refs/remotes/".length).split("/").slice(1).join("/") === ref);
}

/** The repository's shared git directory, from any path in it; `undefined` when git finds none there. */
export async function commonDirOf(path: string): Promise<string | undefined> {
	if (!existsSync(path)) return undefined;
	const run = answered(await git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), path);
	return run.kind === "ok" && run.stdout ? pathIdentity(run.stdout) : undefined;
}

/** The shared git directory and HEAD commit of the checkout at `dir`; `undefined` when `dir` is no git checkout or HEAD names no commit. */
export async function headAt(dir: string): Promise<{ commonDir: string; head: string } | undefined> {
	const commonDir = await commonDirOf(dir);
	const head = commonDir ? await commitOf(dir, "HEAD") : undefined;
	return commonDir && head ? { commonDir, head } : undefined;
}

/**
 * The `git status --porcelain --untracked-files=normal` lines of the checkout at `dir` (ignored files aside): one per changed or untracked
 * path, untracked ones starting with `?? `. `undefined` when git cannot tell.
 */
export async function statusAt(dir: string): Promise<string[] | undefined> {
	const status = answered(await git(dir, ["status", "--porcelain", "--untracked-files=normal"]), `the status of ${dir}`);
	return status.kind === "ok" ? status.stdout.split("\n").filter(Boolean) : undefined;
}

/** Whether the checkout at `dir` has no uncommitted change and no untracked file (ignored files aside); false when git cannot tell. */
export async function cleanAt(dir: string): Promise<boolean> {
	return (await statusAt(dir))?.length === 0;
}

/**
 * Whether commit `sha` is `base` or one of its ancestors: git's exit 0 or 1. Any other answer, such as 128 for a commit `repo` does
 * not have, and a git that dies, throw a `GitReadError`: an unknown commit is never "not an ancestor".
 */
export async function contains(repo: string, sha: string, base: string): Promise<boolean> {
	const what = `whether ${base} holds ${sha} in ${repo}`;
	const run = answered(await git(repo, ["merge-base", "--is-ancestor", sha, base]), what);
	if (run.kind === "ok") return true;
	if (run.code === 1) return false;
	throw new GitReadError(`could not read ${what} (${run.stderr.split("\n")[0] || `git exited ${run.code}`})`);
}

/** The full ref of branch `ref`'s upstream in `repo` (`refs/remotes/origin/feat/x`), or `undefined` when it has none. */
export async function upstreamOf(repo: string, ref: string): Promise<string | undefined> {
	const what = `the upstream of ${ref} in ${repo}`;
	const run = answered(await git(repo, ["for-each-ref", "--format=%(upstream)", `refs/heads/${ref}`]), what);
	if (run.kind !== "ok") throw new GitReadError(`could not read ${what} (${run.stderr.split("\n")[0] || `git exited ${run.code}`})`);
	return run.stdout.split("\n")[0] || undefined;
}

/** How many reads that each spawn git a batch runs at once (a list's branch states, a restored list's phases). */
export const GIT_READS_AT_ONCE = 4;

/** `fn` over `items`, at most `limit` at a time, results in order. */
export async function mapLimited<T, R>(items: readonly T[], fn: (item: T) => Promise<R>, limit = GIT_READS_AT_ONCE): Promise<R[]> {
	const out = new Array<R>(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const i = next++;
			out[i] = await fn(items[i]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return out;
}

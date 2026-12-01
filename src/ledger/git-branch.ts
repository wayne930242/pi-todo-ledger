/**
 * The git reads behind a todo's branch binding (`metadata.boundBranch`, head-evidence.ts): which branch a launch's worktree is on,
 * a branch's head, and whether a commit is in a base. Only the ledger's tool layer calls these; `src/state/` stays git-free.
 */

import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";

/** How long one git command may take: a completion waits on a few of them inside the session's call queue. */
export const GIT_TIMEOUT_MS = 5000;

/**
 * How a git command ended: `ok`; `exit`, git's own answer through its exit code (1 with nothing on stderr is "no such ref" or "not an
 * ancestor"); or `died`, when git gave no answer: it timed out, was killed by a signal, or could not start.
 */
type GitRun = { kind: "ok"; stdout: string } | { kind: "exit"; code: number; stderr: string } | { kind: "died"; why: string };

/** A git read that gave no answer; the check refuses rather than guess what git would have said. */
export class GitReadError extends Error {}

function git(cwd: string, args: string[]): Promise<GitRun> {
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

const real = (path: string) => {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
};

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
	if (!worktree || !gitDir || !commonDir || real(gitDir) === real(commonDir)) return undefined;
	const parent = existsSync(parentCwd) ? answered(await git(parentCwd, ["rev-parse", "--path-format=absolute", "--show-toplevel"]), parentCwd) : undefined;
	if (parent?.kind === "ok" && real(parent.stdout) === real(worktree)) return undefined;
	const ref = answered(await git(dir, ["symbolic-ref", "--short", "-q", "HEAD"]), what);
	if (ref.kind !== "ok" || !ref.stdout) return undefined;
	const start = await commitOf(dir, "HEAD");
	if (!start) return undefined;
	return { repo: commonDir, ref: ref.stdout, worktree, start };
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
	const run = answered(await git(repo, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]), `${rev} in ${repo}`);
	if (run.kind === "ok" && /^[0-9a-f]{40,64}$/.test(run.stdout)) return run.stdout;
	if (run.kind === "exit" && run.code === 1 && !run.stderr) return undefined;
	throw new GitReadError(`could not read ${rev} in ${repo} (${run.kind === "exit" ? run.stderr.split("\n")[0] || `git exited ${run.code}` : "no commit sha"})`);
}

/** Where a branch with no `base` of its own is merged: the remote's default branch as last fetched, else `main`, else `master`. */
const DEFAULT_BASES = [
	{ ref: "refs/remotes/origin/HEAD", name: "origin/HEAD" },
	{ ref: "refs/heads/main", name: "main" },
	{ ref: "refs/heads/master", name: "master" },
];

/** The base a branch is judged merged into: `base` when given, else the first default that exists; `undefined` when none resolves. */
export async function baseOf(repo: string, base: string | undefined): Promise<{ name: string; sha: string } | undefined> {
	for (const candidate of base === undefined ? DEFAULT_BASES : [{ ref: base, name: base }]) {
		const sha = await commitOf(repo, candidate.ref);
		if (sha) return { name: candidate.name, sha };
	}
	return undefined;
}

/** Whether `base` names branch `ref` itself or one of its remote-tracking refs in `repo`. */
export async function isBranchItself(repo: string, base: string, ref: string): Promise<boolean> {
	const run = answered(await git(repo, ["rev-parse", "--symbolic-full-name", base]), `base ${base} in ${repo}`);
	const full = run.kind === "ok" ? run.stdout : "";
	return full === `refs/heads/${ref}` || (full.startsWith("refs/remotes/") && full.slice("refs/remotes/".length).split("/").slice(1).join("/") === ref);
}

/** The repository's shared git directory, from any path in it; `undefined` when git finds none there. */
export async function commonDirOf(path: string): Promise<string | undefined> {
	if (!existsSync(path)) return undefined;
	const run = answered(await git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), path);
	return run.kind === "ok" && run.stdout ? real(run.stdout) : undefined;
}

/**
 * The checkout at `dir`: its repository's shared git directory, its HEAD commit, and whether its files match HEAD with nothing untracked
 * (`git status --porcelain --untracked-files=normal` prints nothing; ignored files do not count). `undefined` when `dir` is no git checkout or HEAD names no commit.
 */
export async function checkoutAt(dir: string): Promise<{ commonDir: string; head: string; clean: boolean } | undefined> {
	const here = await headAt(dir);
	return here && { ...here, clean: await cleanAt(dir) };
}

/** The shared git directory and HEAD commit of the checkout at `dir`; `undefined` when `dir` is no git checkout or HEAD names no commit. */
export async function headAt(dir: string): Promise<{ commonDir: string; head: string } | undefined> {
	const commonDir = await commonDirOf(dir);
	const head = commonDir ? await commitOf(dir, "HEAD") : undefined;
	return commonDir && head ? { commonDir, head } : undefined;
}

/** Whether the checkout at `dir` has no uncommitted change and no untracked file (ignored files aside); false when git cannot tell. */
export async function cleanAt(dir: string): Promise<boolean> {
	const status = answered(await git(dir, ["status", "--porcelain", "--untracked-files=normal"]), `the status of ${dir}`);
	return status.kind === "ok" && status.stdout === "";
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

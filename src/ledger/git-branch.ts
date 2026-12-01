/**
 * The git reads behind a todo's branch binding (`metadata.boundBranch`, head-evidence.ts): which branch a launch's worktree is on,
 * a branch's head, and whether a commit is in a base. Only the ledger's tool layer calls these; `src/state/` stays git-free.
 */

import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";

/** How long one git command may take: a completion waits on a few of them inside the session's call queue. */
export const GIT_TIMEOUT_MS = 5000;

interface GitRun { ok: boolean; stdout: string; stderr: string; code?: number }

function git(cwd: string, args: string[]): Promise<GitRun> {
	return new Promise((resolve) => {
		execFile(
			"git",
			["-C", cwd, ...args],
			{ encoding: "utf8", timeout: GIT_TIMEOUT_MS, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } },
			(error, stdout, stderr) => {
				const code = error && typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : undefined;
				resolve({ ok: !error, stdout: String(stdout).trim(), stderr: String(stderr).trim() || (error ? error.message : ""), ...(code !== undefined ? { code } : {}) });
			},
		);
	});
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
	const paths = await git(dir, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"]);
	if (!paths.ok) return undefined;
	const [worktree, gitDir, commonDir] = paths.stdout.split("\n");
	if (!worktree || !gitDir || !commonDir || real(gitDir) === real(commonDir)) return undefined;
	const parent = existsSync(parentCwd) ? await git(parentCwd, ["rev-parse", "--path-format=absolute", "--show-toplevel"]) : undefined;
	if (parent?.ok && real(parent.stdout) === real(worktree)) return undefined;
	const ref = await git(dir, ["symbolic-ref", "--short", "-q", "HEAD"]);
	if (!ref.ok || !ref.stdout) return undefined;
	const start = await commitOf(dir, "HEAD");
	if (!start) return undefined;
	return { repo: commonDir, ref: ref.stdout, worktree, start };
}

/** Why `repo` cannot be read as a git repository, or `undefined` when it can. */
export async function unreadableRepo(repo: string): Promise<string | undefined> {
	if (!existsSync(repo)) return `${repo} does not exist`;
	const run = await git(repo, ["rev-parse", "--git-dir"]);
	return run.ok ? undefined : `${repo} is not a readable git repository (${run.stderr.split("\n")[0] || "git failed"})`;
}

/** The full sha of the commit `rev` names in `repo`, or `undefined` when it names none. `rev` never starts with `-` (validated binding). */
export async function commitOf(repo: string, rev: string): Promise<string | undefined> {
	const run = await git(repo, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
	return run.ok && /^[0-9a-f]{40,64}$/.test(run.stdout) ? run.stdout : undefined;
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
	const run = await git(repo, ["rev-parse", "--symbolic-full-name", base]);
	const full = run.ok ? run.stdout : "";
	return full === `refs/heads/${ref}` || (full.startsWith("refs/remotes/") && full.slice("refs/remotes/".length).split("/").slice(1).join("/") === ref);
}

/** The repository's shared git directory, from any path in it; `undefined` when it cannot be read. */
export async function commonDirOf(path: string): Promise<string | undefined> {
	if (!existsSync(path)) return undefined;
	const run = await git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	return run.ok && run.stdout ? real(run.stdout) : undefined;
}

/** Whether commit `sha` is `base` or one of its ancestors. A commit `repo` does not have counts as not contained. */
export async function contains(repo: string, sha: string, base: string): Promise<boolean> {
	return (await git(repo, ["merge-base", "--is-ancestor", sha, base])).ok;
}

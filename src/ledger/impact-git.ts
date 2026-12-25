/** Git object reads for project impact proofs. No checkout code, diff drivers, fetch, replacement history or pathspec magic. */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { baseOf, GIT_TIMEOUT_MS, pathIdentity } from "./git-branch.ts";
import type { BoundBranch } from "./head-evidence.ts";

const execute = promisify(execFile);
const DECLARATION = ".pi/ledger-impact.json";
export const commitId = (s: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
const pathName = /^(?:[\w@+.-]+\/)*[\w@+.-]+\/?$/;
const allowedPath = (s: unknown): s is string => typeof s === "string" && pathName.test(s) && !s.split("/").some(p => p === "." || p === "..");

async function git(dir: string, ...args: string[]): Promise<string> {
	const { stdout } = await execute("git", ["--no-replace-objects", "--literal-pathspecs", "-c", "core.commitGraph=false", "-c", "core.fsmonitor=false", "-C", dir, ...args], {
		timeout: GIT_TIMEOUT_MS, maxBuffer: 64 << 20 /* the file list of a large repository passes the default 1 MiB */, encoding: "buffer", env: {
			...process.env, GIT_NO_LAZY_FETCH: "1", GIT_GRAFT_FILE: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0",
		},
	});
	return new TextDecoder("utf8", { fatal: true }).decode(stdout);
}

export interface Declaration { at: string; command: string }
export const npmScript = (command: string) => /^npm run [\w:@+][\w:@+-]*$/.test(command);

/** The entry point cannot be left out of self. Package scripts take their definition from the root manifest. */
function entryPoint(command: string): string | undefined {
	if (npmScript(command) || /^(?:pnpm|bun) run [\w:@+-]+$/.test(command)) return "package.json";
	const script = /^(?:(?:node|bun|python3?|bash|sh) (?:\.\/)?|\.\/)([\w./@+-]+)$/.exec(command)?.[1];
	return script && !script.startsWith("-") && allowedPath(script) ? script : undefined;
}

/** Only tracked regular files. A symlink (including a directory member) could refer to code outside the declared inputs. */
async function inputs(repo: string, rev: string, paths: string[], entry: string): Promise<string | undefined> {
	const names = paths.map(path => path.replace(/\/$/, ""));
	const listing = await git(repo, "ls-tree", "-r", "-z", "--full-tree", rev, "--", ...names);
	const files = listing.split("\0").filter(Boolean);
	if (!files.every(line => /^100(?:644|755) blob [0-9a-f]+\t/.test(line))) return;
	const found = new Set(files.map(line => line.slice(line.indexOf("\t") + 1)));
	if (!found.has(entry) || paths.some(p => p.endsWith("/") ? ![...found].some(f => f.startsWith(p)) : !found.has(p))) return;
	return listing;
}

/** The analyzer runs in an ordinary shell: reject history overlays there too, not just in our reads. */
export async function plainHistory(dir: string, head: string): Promise<boolean> {
	const info = await git(dir, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--is-shallow-repository", "HEAD");
	const [root, common, shallow, actual, end] = info.split("\n");
	return end === "" && actual === head && shallow === "false" && pathIdentity(dir) === pathIdentity(root) &&
		!existsSync(join(common, "info/grafts")) && !process.env.GIT_GRAFT_FILE && !process.env.GIT_REPLACE_REF_BASE &&
		!(await git(dir, "for-each-ref", "--count=1", "refs/replace/")) &&
		(await git(dir, "ls-files", "-v", "-z")).split("\0").every(line => !line || line.startsWith("H "));
}

/** Read only the project's base, never a caller-supplied branch. Ambiguous merge bases and all read errors cost a rerun. */
export async function policyFor(binding: BoundBranch, head: string, source = head): Promise<Declaration | string> {
	const { repo, ref, start } = binding;
	if (!start || ![head, source, start].every(commitId)) return "need a launch and full commit ids";
	try {
		const { sha, name } = await baseOf({ repo, ref });
		if (!sha || (binding.base && binding.base !== name)) return "no matching project base for the declaration";
		const baseRef = name === "origin/HEAD" ? "refs/remotes/origin/HEAD" : name.startsWith("refs/") ? name : `refs/heads/${name}`;
		if ((await git(repo, "rev-parse", "--verify", `${baseRef}^{commit}`)).trim() !== sha) return "uncertain base history";
		// From the launch, not from the head: a merge of the base moves the head's, and the declaration stays the one the launch had.
		const at = (await git(repo, "merge-base", "--all", start, sha)).trim();
		if (!commitId(at)) return "ambiguous history";
		for (const [a, b] of [[at, start], [start, source], [source, head]]) {
			if (a !== b) await git(repo, "merge-base", "--is-ancestor", a, b);
		}
		// The analyzer judges all that lies between source and head, so what a merge of the base brought in counts as the change. Another branch's work does not come this way.
		for (const merge of (await git(repo, "rev-list", "--merges", "--parents", head, `^${source}`, `^${sha}`)).split("\n").filter(Boolean)) {
			const [, first, ...others] = merge.split(" ");
			try {
				await git(repo, "merge-base", "--is-ancestor", source, first);
				for (const parent of others) await git(repo, "merge-base", "--is-ancestor", parent, sha);
			} catch { return `history includes a merge of something other than ${name}`; }
		}
		const raw = await git(repo, "cat-file", "blob", `${at}:${DECLARATION}`);
		if (Buffer.byteLength(raw) > 16 * 1024) return "oversized declaration";
		const data = JSON.parse(raw);
		const entry = typeof data?.command === "string" && entryPoint(data.command);
		if (!entry || data.v !== 1 || !Array.isArray(data.self) || !data.self.length || !data.self.every(allowedPath)) return "invalid project declaration";
		const paths: string[] = [DECLARATION, ...data.self];
		const trusted = await inputs(repo, at, paths, entry);
		if (!trusted || (await inputs(repo, head, paths, entry)) !== trusted || (source !== at && (await inputs(repo, source, paths, entry)) !== trusted)) return "declaration or analyzer dependencies changed or incomplete";
		// A merge that kept the old analyzer although the base it took had changed it: the branch does not choose over the base.
		for (const merged of (await git(repo, "merge-base", "--all", head, sha)).split("\n").filter(Boolean)) {
			if (merged !== at && (await inputs(repo, merged, paths, entry)) !== trusted) return `${name} changed the declaration or analyzer dependencies`;
		}
		return { at, command: data.command };
	} catch { return "cannot verify project history or declaration (.pi/ledger-impact.json)"; }
}

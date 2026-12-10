/**
 * Whether a check's commands exist in the repository, read with bounded synchronous file reads and nothing else: no `PATH` lookup, no
 * child process, no network. The repository root is found by walking up from a directory to the one holding `.git` (a file or a
 * directory). Only these forms are looked up; any other command passes unread:
 *
 * - `npm run <script>` (also `run-script`), `npm test`, `pnpm run <script>`, `pnpm test`, and `pnpm <script>` when `<script>` is no
 *   pnpm command: the nearest `package.json` from the command's directory up to the root must declare the script;
 * - `make <target>`: a `Makefile` (or `makefile`, `GNUmakefile`) in the command's directory must declare the target;
 * - `./path` or `../path`: the file must exist inside the repository.
 *
 * A leading `cd <dir> &&` with a relative directory moves the lookup there; options before the subcommand (`npm --prefix x test`,
 * `make -C x`), an absolute or home path, and a directory outside the repository leave the command unread.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseRun } from "./witness.ts";

/** A command the repository does not have, and the closest command it does. */
export interface MissingCommand {
	command: string;
	why: string;
	closest?: string;
}

const MAX_FILE_BYTES = 1 << 20;
const MAX_ENTRIES = 2000;

/** The directory holding `.git` at or above `dir`, or `undefined`. */
export function repoRoot(dir: string): string | undefined {
	let at = resolve(dir);
	for (;;) {
		if (existsSync(join(at, ".git"))) return at;
		const up = dirname(at);
		if (up === at) return undefined;
		at = up;
	}
}

const inside = (root: string, path: string) => {
	const rel = relative(root, path);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

function readSmall(path: string): string | undefined {
	try {
		const stat = statSync(path);
		return stat.isFile() && stat.size <= MAX_FILE_BYTES ? readFileSync(path, "utf8") : undefined;
	} catch {
		return undefined;
	}
}

/** The nearest `package.json` from `dir` up to `root`, with its script names. */
function packageScripts(dir: string, root: string): { path: string; scripts: string[] } | undefined {
	for (let at = dir; inside(root, at); at = dirname(at)) {
		const text = readSmall(join(at, "package.json"));
		if (text !== undefined) {
			try {
				const scripts = (JSON.parse(text) as { scripts?: unknown }).scripts;
				return { path: join(at, "package.json"), scripts: scripts && typeof scripts === "object" ? Object.keys(scripts) : [] };
			} catch {
				return { path: join(at, "package.json"), scripts: [] };
			}
		}
		if (at === root) break;
	}
	return undefined;
}

/** The targets a Makefile in `dir` declares, or `undefined` when it has none. */
function makeTargets(dir: string): { path: string; targets: string[] } | undefined {
	for (const name of ["GNUmakefile", "makefile", "Makefile"]) {
		const text = readSmall(join(dir, name));
		if (text === undefined) continue;
		const targets = new Set<string>();
		for (const line of text.split("\n")) {
			const m = /^([^\s#:=][^:=]*?)\s*::?(?!=)/.exec(line);
			if (!m) continue;
			for (const target of m[1].split(/\s+/)) if (target && !target.startsWith(".") && !/[%$]/.test(target)) targets.add(target);
		}
		return { path: join(dir, name), targets: [...targets] };
	}
	return undefined;
}

/** Levenshtein distance. */
function distance(a: string, b: string): number {
	let row = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		const next = [i];
		for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
		row = next;
	}
	return row[b.length];
}

/** The candidate closest to `name`: one containing the other first, then the smallest edit distance. */
export function closest(name: string, candidates: readonly string[]): string | undefined {
	let best: { c: string; score: [number, number] } | undefined;
	for (const c of candidates) {
		const score: [number, number] = [c.includes(name) || name.includes(c) ? 0 : 1, distance(name, c)];
		if (!best || score[0] < best.score[0] || (score[0] === best.score[0] && score[1] < best.score[1])) best = { c, score };
	}
	return best?.c;
}

const NPM_RUN = new Set(["run", "run-script", "rum", "urn"]);
const NPM_TEST = new Set(["test", "t", "tst"]);
/** pnpm's own commands: any other first word is a script it runs. */
const PNPM_COMMANDS = new Set([
	"add", "audit", "bin", "c", "cache", "cat-file", "cat-index", "ci", "clean", "config", "create", "dedupe", "deploy", "dlx", "doctor", "env",
	"exec", "fetch", "find-hash", "help", "i", "import", "init", "install", "install-test", "it", "licenses", "link", "list", "ln", "ls",
	"outdated", "pack", "patch", "patch-commit", "patch-remove", "prune", "publish", "rb", "rebuild", "recursive", "remove", "rm", "root",
	"self-update", "server", "setup", "start", "store", "un", "uninstall", "unlink", "up", "update", "upgrade", "why", "x",
]);

/** Why `command`, run from `dir` in repository `root`, names nothing there, or `undefined` when it does or is not looked up. */
function missing(command: string, dir: string, root: string): MissingCommand | undefined {
	const run = parseRun(command);
	if (!run) return undefined;
	let at = dir;
	if (run.cd !== undefined) {
		if (isAbsolute(run.cd) || run.cd.startsWith("~")) return undefined;
		at = resolve(dir, run.cd);
	}
	if (!inside(root, at)) return undefined;
	const words = run.words.slice(run.words.findIndex((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)));
	const [tool, sub, arg] = words;
	const swap = (from: string, to: string) => command.replace(new RegExp(`(^|\\s)${from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\\s|$)`), `$1${to}`);
	const script = (name: string, rewrite: (to: string) => string): MissingCommand | undefined => {
		const pkg = packageScripts(at, root);
		if (!pkg) return { command, why: `no package.json in ${at} or above it in the repository` };
		if (pkg.scripts.includes(name)) return undefined;
		const near = closest(name, pkg.scripts);
		return { command, why: `${pkg.path} has no script "${name}"`, ...(near ? { closest: rewrite(near) } : {}) };
	};
	if (tool === "npm" || tool === "pnpm") {
		if (!sub || sub.startsWith("-")) return undefined;
		if (NPM_RUN.has(sub) || (tool === "pnpm" && sub === "run")) {
			return arg && !arg.startsWith("-") ? script(arg, (to) => swap(arg, to)) : undefined;
		}
		const runner = `${tool} run`;
		if (NPM_TEST.has(sub)) return script("test", (to) => `${runner} ${to}`);
		if (tool === "pnpm" && !PNPM_COMMANDS.has(sub)) return script(sub, (to) => swap(sub, to));
		return undefined;
	}
	if (tool === "make") {
		const args = words.slice(1);
		if (args.some((a) => a.startsWith("-"))) return undefined;
		const target = args.find((a) => !a.includes("="));
		if (!target) return undefined;
		const make = makeTargets(at);
		if (!make) return { command, why: `no Makefile in ${at}` };
		if (make.targets.includes(target)) return undefined;
		const near = closest(target, make.targets);
		return { command, why: `${make.path} has no target "${target}"`, ...(near ? { closest: swap(target, near) } : {}) };
	}
	if (tool && /^\.{1,2}\//.test(tool)) {
		const path = resolve(at, tool);
		if (!inside(root, path)) return undefined;
		if (existsSync(path)) return undefined;
		let entries: string[] = [];
		try {
			entries = readdirSync(dirname(path)).slice(0, MAX_ENTRIES);
		} catch { /* the directory is missing too */ }
		const near = closest(basename(path), entries);
		const prefix = tool.slice(0, tool.length - basename(tool).length);
		return { command, why: `${path} does not exist`, ...(near ? { closest: swap(tool, `${prefix}${near}`) } : {}) };
	}
	return undefined;
}

/** The commands of `commands` the repository holding `dir` does not have; none when `dir` is in no repository. */
export function missingCommands(commands: readonly string[], dir: string): MissingCommand[] {
	const root = repoRoot(dir);
	if (!root) return [];
	return commands.flatMap((command) => missing(command, resolve(dir), root) ?? []);
}

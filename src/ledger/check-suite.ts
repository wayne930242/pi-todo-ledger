import { sanitizeTerminalText } from "../tool/sanitize.ts";
import type { Task } from "../tool/types.ts";
import { plainRun } from "./witness.ts";

// Ignore only options we know don't select tests. Leave unknown arguments, paths, filters and projects in place.
const unscoped = /^(?:--|-[qvx]+|--(?:verbose|quiet|silent|ci|runInBand|run|coverage|no-coverage|no-cache|no-build|no-restore|no-fail-fast|nocapture|all-features|workspace|release|locked|recursive)|-r|-count=\d+|--maxWorkers=\S+)$/;
const nodeOption = /^--test(?:-force-exit|-timeout=\d+|-concurrency=\d+|-reporter=\w+)?$/;
const packageDir = /^(?:--dir|--prefix|--cwd|-C)$/;

/** The runner behind `npx`, `bunx`, `uv run [options]` and `python -m`. */
function unwrapped(words: string[]): string[] {
	if (words[0] === "npx" || words[0] === "bunx") return words.slice(1);
	const pytest = words.indexOf("pytest"), before = words.slice(0, pytest);
	if (pytest < 0 || before.some(word => word.endsWith(".py"))) return words;
	if (/^python[\d.]*$/.test(words[0]) && before.at(-1) === "-m") return words.slice(pytest);
	return words[0] === "uv" && words[1] === "run" ? words.slice(pytest) : words;
}

function wholeSuite(command: string): boolean {
	const run = plainRun(command);
	if (!run) return false;
	const start = run.words.findIndex(word => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
	const [tool, ...args] = unwrapped(run.words.slice(start));
	if (tool === "npm" || tool === "pnpm" || tool === "yarn") {
		if (packageDir.test(args[0])) args.splice(0, 2);
		else if (/^--(?:dir|prefix|cwd)=./.test(args[0])) args.shift();
		if (args[0] === "run" || args[0] === "run-script") args.shift();
	}
	const configuration = tool === "dotnet" ? args.findIndex(arg => arg === "-c" || arg === "--configuration") : -1;
	if (configuration >= 0) args.splice(configuration, 2);
	const rest = args.filter(arg => !unscoped.test(arg)).join(" ");
	switch (tool) {
		case "npm": case "pnpm": case "yarn": case "cargo": case "dotnet": return rest === "test";
		case "go": return rest === "test ./...";
		case "vitest": return rest === "run";
		case "pytest": return rest === "";
		case "bun": return rest === "test" || rest === "run test";
		case "node": return args.includes("--test") && args.every(arg => nodeOption.test(arg));
		default: return false;
	}
}

const checkpoint = /\b(?:releas(?:e|es|ing)|publish(?:es|ing)?|trains?|merg(?:e|es|ing))\b|發佈|發布|發版|釋出|上線|合併|整合|列車|交車/i;

/** A command already on this todo was warned about when it was set. No ledger field or session cache is needed. */
export function suiteWarnings(task: Task, commands: readonly string[], previous: readonly string[]): string[] {
	if ([task.subject, task.graph, task.metadata?.graph].some(label => typeof label === "string" && checkpoint.test(label))) return [];
	return commands.filter(command => !previous.includes(command) && wholeSuite(command)).map(command =>
		sanitizeTerminalText(`Todo check: #${task.id} "${command}": a small task's check names the test files that cover it; the whole suite runs once, at the release`));
}

import { sanitizeTerminalText } from "../tool/sanitize.ts";
import type { Task } from "../tool/types.ts";
import { plainRun } from "./witness.ts";

// Ignore only options we know don't select tests. Leave unknown arguments, paths, filters and projects in place.
const unscoped = /^(?:--|-[qvx]+|--(?:verbose|quiet|silent|ci|runInBand|run|coverage|no-coverage|no-cache|no-build|no-restore|no-fail-fast|nocapture|all-features|workspace|release|locked)|-count=\d+)$/;
const packageDir = /^(?:--dir|--prefix|--cwd|-C)$/;

function wholeSuite(command: string): boolean {
	const run = plainRun(command);
	if (!run) return false;
	const start = run.words.findIndex(word => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
	const [tool, ...args] = run.words.slice(start);
	if (tool === "npm" || tool === "pnpm" || tool === "yarn") {
		if (packageDir.test(args[0])) args.splice(0, 2);
		else if (/^--(?:dir|prefix|cwd)=./.test(args[0])) args.shift();
		if (args[0] === "run" || args[0] === "run-script") args.shift();
	}
	const rest = args.filter(arg => !unscoped.test(arg)).join(" ");
	switch (tool) {
		case "npm": case "pnpm": case "yarn": case "cargo": case "dotnet": return rest === "test";
		case "go": return rest === "test ./...";
		case "vitest": return rest === "run";
		case "pytest": return rest === "";
		default: return false;
	}
}

const checkpoint = /\b(?:release|publish|train|merge)\b|發佈|發布|發版|釋出|合併|列車|交車/i;

/** A command already on this todo was warned about when it was set. No ledger field or session cache is needed. */
export function suiteWarnings(task: Task, commands: readonly string[], previous: readonly string[]): string[] {
	if ([task.subject, task.graph, task.metadata?.graph].some(label => typeof label === "string" && checkpoint.test(label))) return [];
	return commands.filter(command => !previous.includes(command) && wholeSuite(command)).map(command =>
		sanitizeTerminalText(`Todo check: #${task.id} "${command}": a small task's check names the test files that cover it; the whole suite runs once, at the release`));
}

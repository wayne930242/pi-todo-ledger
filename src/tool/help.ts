import { CHECK_DESCRIPTION } from "./types.ts";

const sections = [
	"create: subject (short imperative), description (detail), activeForm ('writing tests'), blockedBy (existing prerequisite IDs). Or tasks:[{subject,...}] for an atomic batch, no dependencies within it. Create prerequisites first.",
	"update: id and changes. append:true adds description below the existing text with a blank line between; otherwise description replaces it. addBlockedBy/removeBlockedBy change dependencies. A null metadata value drops that key. points (effort) and anchor (completion check, e.g. test command) replace. graph: single-loop, fan-out/fan-in or orchestrator-worker; null clears. On create/update, before places the task or whole batch before an open local ID; prerequisites still come first.",
	"list: open by default; filter by status or use includeDeleted for all. get/delete need id. Delete is a tombstone. clear resets the list.",
	`check: ${CHECK_DESCRIPTION} Update verdict: index into check.verdicts, who, result, head (commit judged; required when bound), at. evidence appends runs: command, result, ref (run or child:<id>), sha (tested revision), at (ISO 8601, default now).`,
	"waitsOn: what is pending, or links: car:<sha> train:<code> ticket:<id> release:<app>/<env>@<v> todo:<s8>#<id> item:<p_id>. Use 7–40 hex digits for <sha>. A todo can also use todo:<uid>. Separate links with spaces; all must be satisfied. Alternatively, use monitor:<uuid> or loop:<uuid> alone (lowercase UUIDv4, not a local number). Free text needs manual follow-up. Wait suppresses close/stale reminders; complete/delete clears it. until alone ends at its ISO 8601 deadline. Clear both with null to end early.",
	"move: ids (local), to (exact destination session ID). dropBlockers removes dependency edges crossing the selection instead of refusing. import: path (cwd-relative snapshot) or session (ID, unique prefix or .jsonl). append:true imports a move file into this list instead of copying a snapshot.",
];

export function todoHelp(topic?: string): string {
	const matches = sections.filter(line => line.toLowerCase().includes(topic?.trim().toLowerCase() ?? ""));
	return (matches.length ? matches : sections).join("\n");
}

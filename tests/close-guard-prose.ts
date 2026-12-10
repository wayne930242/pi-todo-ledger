/**
 * A copy of anchorloop's close-guard rule that decides whether a todo anchor without backticks is prose (`readsAsProse`), from
 * ~/projects/anchorloop/pi/support/close-guard-rules.ts at anchorloop 8a476d1 (file last changed in 4df9701). The close guard is a
 * version 1 reader of `anchor`: an anchor it does not read as prose it takes as one command to run. Keep this copy in step with it.
 */
import { statSync } from "node:fs";
import { join } from "node:path";

const BUILTINS = new Set(["cd", "test", "[", ".", "source", "export", "set", "env", "exec", "eval", "time", "command", "echo", "printf", "true", "false", "pushd"]);
function runnable(word: string, path: string): boolean {
	if (BUILTINS.has(word)) return true;
	return path.split(":").some(dir => { try { const st = statSync(join(dir, word)); return !!dir && st.isFile() && (st.mode & 0o111) !== 0; } catch { return false; } });
}
const PROSY = /^[A-Z][\w-]*\s+[a-z]+(?=\s|$|[,;:]|\.(?:\s|$))|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|,\s/u;
export function readsAsProse(text: string, path = process.env.PATH ?? ""): boolean {
	if (text.includes("`")) return false;
	const trimmed = text.trim(), word = trimmed.split(/\s+/)[0].replace(/[;&|]+$/, "");
	const runs = /[/~]/.test(word) || word.startsWith(".") || /^[A-Za-z_]\w*=/.test(word) || /^[A-Z][a-z]+-[A-Z]\w+$/.test(word) || runnable(word, path);
	return !runs && PROSY.test(trimmed.replace(/'[^']*'|"[^"]*"/g, "''"));
}

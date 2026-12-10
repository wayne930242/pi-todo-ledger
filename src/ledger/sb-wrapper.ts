/**
 * sb's heavy-slot wrapper forms (CONTRACT.md, sb's wrapper forms): pi-straw-boss rewrites a heavy command in place at pi's `tool_call`,
 * before it runs, so the command a monitor or a shell runs is not the one the agent wrote. These are the only two shapes the ledger reads
 * as sb's; anything else, however close, is no wrapper. The parse alone proves nothing about who wrote the text: the witness recorder
 * trusts it only for a call whose unwrapped command it read itself (witness-recorder.ts).
 *
 * - `MonitorCreate`: `<q node> <q cli> heavy run --class <c> --tier <t> --session <q> --name <q> --label <q> [--bypass <b>] -- sh -c <q command>`
 * - `bash`: `export SB_HEAVY_HELD=<k> SB_HEAVY_ID=<hex>`, then zero or more `export NAME=<value>` lines, each on its own line, then the command.
 *
 * `<q …>` is POSIX single-quoting: the text between `'` and `'`, each `'` in it written `'\''`.
 */

/** A single-quoted word as sb's `quote()` writes it. */
const QUOTED = String.raw`'(?:[^']|'\\'')*'`;
const WORD = String.raw`[\w.-]+`;

const MONITOR_FORM = new RegExp(
	String.raw`^${QUOTED} ${QUOTED} heavy run --class ${WORD} --tier ${WORD} --session ${QUOTED} --name ${QUOTED} --label ${QUOTED}(?: --bypass ${WORD})? -- sh -c (${QUOTED})$`,
);
const BASH_FORM = new RegExp(String.raw`^export SB_HEAVY_HELD=\d+ SB_HEAVY_ID=[0-9a-f]+\n(?:export [A-Z_][A-Z0-9_]*=(?:${WORD}|${QUOTED})\n)*([\s\S]+)$`);

const unquote = (quoted: string) => quoted.slice(1, -1).replaceAll(String.raw`'\''`, "'");

/** The command the agent wrote, read out of sb's wrapper form `command`; `command` itself when it is in neither form. */
export function unwrapHeavy(command: string): string {
	const monitor = MONITOR_FORM.exec(command);
	if (monitor) return unquote(monitor[1]);
	const bash = BASH_FORM.exec(command);
	return bash ? bash[1] : command;
}

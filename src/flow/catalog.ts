/**
 * Where flow templates live and which are in reach of a session: `<agent dir>/flows/*.yaml` (user level) and
 * `<repository root>/.pi/flows/*.yaml` (project level, only when pi says it trusts the project). `<name>.yaml` defines flow `<name>`.
 * Files are read on every call, so an edited
 * template applies to the next expansion and never to todos already in a list.
 */

import { existsSync } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { type BrokenTemplate, type FlowTemplate, parseTemplate } from "./template.ts";

export type FlowLevel = "user" | "project";

export interface FlowDir {
	level: FlowLevel;
	dir: string;
	/** Why the directory is not read: a project pi does not trust. */
	skipped?: string;
}

export interface FlowCatalog {
	dirs: FlowDir[];
	/** Valid templates by name; a name with more than one file is refused by `find`. */
	templates: Map<string, FlowTemplate[]>;
	broken: BrokenTemplate[];
}

/** The nearest directory from `cwd` up that holds `.git`, else `cwd` itself. */
export function repositoryRoot(cwd: string): string {
	const start = resolve(cwd);
	for (let dir = start; ; dir = dirname(dir)) {
		if (existsSync(join(dir, ".git"))) return dir;
		if (dirname(dir) === dir) return start;
	}
}

async function agentDir(): Promise<string> {
	const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
	return getAgentDir();
}

/** The template directories of a session, user level first. */
export async function flowDirs(cwd: string, projectTrusted: boolean): Promise<FlowDir[]> {
	const project = join(repositoryRoot(cwd), ".pi", "flows");
	return [
		{ level: "user", dir: join(await agentDir(), "flows") },
		{ level: "project", dir: project, ...(projectTrusted ? {} : { skipped: "pi does not trust this project" }) },
	];
}

/** `*.yaml` files of `dir` (links followed), sorted; a missing directory has none. */
async function yamlFiles(dir: string): Promise<string[]> {
	let names: string[];
	try {
		names = await readdir(dir);
	} catch {
		return [];
	}
	const files: string[] = [];
	for (const name of names.filter((n) => n.endsWith(".yaml")).sort()) {
		const path = join(dir, name);
		try {
			if ((await stat(path)).isFile()) files.push(path);
		} catch {
			// A dangling link is no template.
		}
	}
	return files;
}

export async function loadCatalog(dirs: FlowDir[]): Promise<FlowCatalog> {
	const templates = new Map<string, FlowTemplate[]>();
	const broken: BrokenTemplate[] = [];
	// One file linked into both levels (or reached by two links) is one template, not a duplicate.
	const seen = new Set<string>();
	for (const { dir, skipped } of dirs) {
		if (skipped) continue;
		for (const file of await yamlFiles(dir)) {
			const real = await realpath(file).catch(() => file);
			if (seen.has(real)) continue;
			seen.add(real);
			let text: string;
			try {
				text = await readFile(file, "utf8");
			} catch (error) {
				broken.push({ file, errors: [`cannot read: ${(error as Error).message}`] });
				continue;
			}
			// The file name names the flow, so a broken file blocks only its own name.
			const name = basename(file, ".yaml");
			const parsed = parseTemplate(text, file);
			if (!parsed.ok) broken.push({ ...parsed.broken, flow: name });
			else if (parsed.template.flow !== name) {
				broken.push({ file, flow: name, errors: [`flow ${parsed.template.flow} does not match the file name; name the file ${parsed.template.flow}.yaml or the flow ${name}`] });
			} else templates.set(name, [...(templates.get(name) ?? []), parsed.template]);
		}
	}
	return { dirs, templates, broken };
}

/** The one valid template named `name`, or why the call cannot use it. */
export function findTemplate(catalog: FlowCatalog, name: string): { template: FlowTemplate } | { error: string } {
	const valid = catalog.templates.get(name) ?? [];
	const invalid = catalog.broken.filter((b) => b.flow === name);
	const files = [...valid.map((t) => t.file), ...invalid.map((b) => b.file)];
	if (files.length > 1) return { error: `flow ${name} is defined in more than one file; keep one:\n${files.map((f) => `  ${f}`).join("\n")}` };
	if (invalid.length) return { error: `flow ${name} in ${invalid[0]!.file} is not a valid template:\n${invalid[0]!.errors.map((e) => `  - ${e}`).join("\n")}` };
	if (valid.length === 1) return { template: valid[0]! };
	const known = [...catalog.templates.keys()].sort();
	const skipped = catalog.dirs.filter((d) => d.skipped).map((d) => ` (${d.dir} not read: ${d.skipped})`);
	return { error: `unknown flow ${name}; known: ${known.length ? known.join(", ") : "none"}${skipped.join("")}` };
}

// This fixture knows only the tiny project in cross-commit-reuse.test.ts.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [flag, base, ...pairs] = process.argv.slice(2);
if (flag !== "--base" || !pairs.length || pairs.length % 2) process.exit(2);
const changed = execFileSync("git", ["diff-tree", "-r", "--no-renames", "--name-only", "-z", base, "HEAD"], { encoding: "utf8" }).split("\0").filter(Boolean);
if (changed.some(path => !/^(src\/(a|b|c|shared)\.js|tests\/[abc]\.test\.js|data\/[abc]\.txt)$/.test(path))) process.exit(2);
const inputs = new Set();
function visit(path) {
	if (inputs.has(path)) return;
	inputs.add(path);
	const source = readFileSync(path, "utf8");
	for (const [, spec] of source.matchAll(/from "(\.[^"]+)"/g)) visit(join(dirname(path), spec));
	for (const [, file] of source.matchAll(/readFileSync\("([^"]+)"/g)) inputs.add(file);
}
while (pairs.length) {
	const part = pairs[1].match(/^node --test (tests\/[abc]\.test\.js)$/);
	if (pairs[0] !== "--part" || !part) process.exit(2);
	visit(part[1]);
	pairs.splice(0, 2);
}
if (changed.some(path => inputs.has(path))) process.exit(1);

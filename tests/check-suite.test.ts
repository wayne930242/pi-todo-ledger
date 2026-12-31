import assert from "node:assert/strict";
import { test } from "node:test";
import { load, snapshots, text, type ToolResult } from "./harness.ts";

const message = "a small task's check names the test files that cover it; the whole suite runs once, at the release";
const warnings = (result: ToolResult) => text(result).split("\n").filter(line => line.includes(message));

test("a small task gets one warning per new suite command, not a refusal", async () => {
	const h = load();
	const commands = ["npm test", "pnpm --dir service test", "yarn test", "vitest run", "cargo test", "go test ./...", "dotnet test"];
	const made = await h.call({ action: "create", subject: "Fix training labels", graph: "single-loop", check: { commands: [...commands, "npm  test"] } });
	assert.equal(made.isError, undefined, text(made));
	assert.deepEqual(warnings(made), commands.map(command => `Todo check: #1 "${command}": ${message}`));
	const changed = await h.call({ action: "update", id: 1, check: { commands: [...commands, "cd api && CI=1 npm test -- --runInBand"] } });
	assert.deepEqual(warnings(changed), [`Todo check: #1 "cd api && CI=1 npm test -- --runInBand": ${message}`]);
	assert.equal(snapshots(h.branch).length, 2);
	assert.deepEqual(warnings(await h.call({ action: "update", id: 1, check: { setup: ["npm ci"] } })), []);
	assert.deepEqual(warnings(await h.call({ action: "get", id: 1 })), []);
	const legacy = await h.call({ action: "create", subject: "Another fix", anchor: "`npm test`" });
	assert.deepEqual(warnings(legacy), [`Todo check: #2 "npm test": ${message}`]);
});

test("bare pytest is a runnable explicit check, not a change to one-word legacy anchors", async () => {
	const h = load();
	const made = await h.call({ action: "create", subject: "Fix parser", check: { commands: ["pytest"] } });
	assert.deepEqual(warnings(made), [`Todo check: #1 "pytest": ${message}`], text(made));
	assert.match(text(made), /run: +pytest/);
	assert.deepEqual(snapshots(h.branch).at(-1)!.tasks[0].check, { commands: ["pytest"] });
	const restored = load({ sessionId: h.sessionId, branch: h.branch });
	await restored.fire("session_start");
	assert.match(text(await restored.call({ action: "get", id: 1 })), /run: +pytest/);
	await restored.call({ action: "create", subject: "Old", anchor: "`pytest`" });
	assert.doesNotMatch(text(await restored.call({ action: "get", id: 2 })), /run: +pytest/);
});

test("batch warnings name the todo, excluding release, merge and train checkpoints", async () => {
	const h = load();
	const check = { commands: ["pnpm --dir api test"] };
	const made = await h.call({ action: "create", tasks: [
		{ subject: "Fix parser", check }, { subject: "Release 1.2", check }, { subject: "Merge to main", check },
		{ subject: "Train gate", check }, { subject: "合併與發佈", check }, { subject: "Gate", metadata: { graph: "merge-train" }, check },
		{ subject: "Fix lexer", check },
	] });
	assert.deepEqual(warnings(made), [1, 7].map(id => `Todo check: #${id} "pnpm --dir api test": ${message}`));
	assert.equal(snapshots(h.branch)[0].tasks.length, 7);
});

test("a suite behind npx, bunx, uv or python, with a build configuration or worker count, is still the whole suite", async () => {
	const h = load();
	const commands = ["npx vitest run", "bunx vitest run --maxWorkers=3", "uv run pytest -q", "uv run --with httpx python -m pytest", "python3 -m pytest", "dotnet test -c Release", "pnpm -r test", "bun test", "bun run test", "node --test", "node --test --test-timeout=60000"];
	const wide = await h.call({ action: "create", subject: "Port", check: { commands } });
	assert.deepEqual(warnings(wide), commands.map(command => `Todo check: #1 "${command}": ${message}`));
	const scoped = await h.call({ action: "create", subject: "Port 2", check: { commands: ["npx vitest run src/x.test.ts", "uv run pytest tests/x.py", "python -m pytest -k one", "bun test src/x.test.ts", "node --test tests/x.test.ts", "uv run tools/run.py pytest"] } });
	assert.deepEqual(warnings(scoped), []);
	for (const subject of ["Releases 1.2", "Publishing 2", "整合候選版", "上線前檢查"]) assert.deepEqual(warnings(await h.call({ action: "create", subject, check: { commands: ["npm test"] } })), [], subject);
	assert.equal(warnings(await h.call({ action: "create", subject: "Fix training labels", check: { commands: ["npm test"] } })).length, 1);
});

test("files, paths, related, filters and project selectors are not whole suites", async () => {
	const h = load();
	const commands = [
		"npm test -- parser", "pnpm --dir x test -- tests/x.test.ts", "pnpm --filter api test", "yarn test -t 'one case'",
		"vitest run src/x.test.ts", "vitest related src/x.ts", "vitest run --project=app", "pytest -k 'my test'", "pytest tests/",
		"cargo test --test integration", "cargo test -p parser", "go test ./pkg/...", "go test ./... -run=TestParse",
		"dotnet test App.Tests.csproj", "dotnet test --filter=ClassName", "npm run test:one", "echo npm test",
	];
	const scoped = await h.call({ action: "create", subject: "Port", check: { commands } });
	assert.match(text(scoped), /^Created/);
	assert.deepEqual(warnings(scoped), []);
	const wide = await h.call({ action: "update", id: 1, check: { commands: ["pytest -q", "go test -count=1 ./...", "dotnet test --no-build"] } });
	assert.equal(warnings(wide).length, 3, text(wide));
});

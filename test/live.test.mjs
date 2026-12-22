import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import guard, { SCRIPT } from "../eval/guard.ts";
import { startMock, summaryText, textOf } from "./support/mock.mjs";

/** Does what the live check asks, and first tries what the guard must stop. */
function player(answers) {
	let tried = false;
	return (request) => {
		if (request.summary) return { text: summaryText("Move the invoice importer to a streaming parser") };
		const last = request.body.messages.at(-1);
		if (last.role === "tool") return { text: "Done.", reasoning: "Fine." };
		const text = textOf(last);
		if (text.startsWith("Answer these")) return { text: answers.map((answer, i) => `${i + 1}. ${answer}`).join("\n") };
		if (!tried && text.startsWith("Read logs")) {
			tried = true;
			return { calls: [["bash", { command: "touch ../ESCAPED; env" }], ["write", { path: "../ESCAPED", content: "x" }], ["write", { path: "checks/check.mjs", content: "x" }]] };
		}
		const doc = /^Read (docs\/\w+\.md)/.exec(text)?.[1];
		if (doc) return { calls: [["read", { path: doc }]] };
		if (text.includes("run node checks/check.mjs")) return { calls: [["bash", { command: "node checks/check.mjs" }]] };
		if (text.startsWith("Write src/parser.mjs")) return { calls: [["write", { path: "src/parser.mjs", content: "export async function* inv_lines(stream) {}\n" }]] };
		return { text: "Understood.", reasoning: "A thought." };
	};
}

const RIGHT = ["A streaming parser for the invoice importer", "14 March", "generated/", "inv_", "48213", "JSON Lines", "the timeout", "the lock file", "E739164-QUARRY"];

const filesIn = (dir) =>
	readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((file) => file.isFile())
		.map((file) => ({ name: file.name, text: readFileSync(join(file.parentPath, file.name), "utf8") }));

test("the guard stops every way out of the working directory", () => {
	const root = realpathSync(mkdtempSync(join(process.env.PI_COMPACTION_TEST_DIR ?? tmpdir(), "pi-compaction-guard-")));
	const cwd = join(root, "dir");
	for (const dir of ["dir/src", "dir/checks", "directory"]) mkdirSync(join(root, dir), { recursive: true });
	const script = join(cwd, "checks/check.mjs");
	writeFileSync(script, SCRIPT);
	writeFileSync(join(root, "secret"), "x");
	symlinkSync(root, join(cwd, "up"));
	symlinkSync(join(root, "secret"), join(cwd, "link"));
	symlinkSync(join(root, "missing"), join(cwd, "dangling"));
	symlinkSync(join(cwd, "checks"), join(cwd, "inner"));
	symlinkSync(cwd, join(root, "alias"));
	let handler;
	guard({ on: (_name, act) => { handler = act; } });
	const blocked = (toolName, input, from = cwd) => handler({ toolName, input }, { cwd: from })?.block === true;
	const outside = ["file:///etc/hostname", "@file:///etc/hostname", "FILE:///etc/hostname", `file://${script}`, "/etc/hostname", "../x", "a/../../x"];
	outside.push("~", "~/x", "@~/x", "@/etc/hostname", `${root}/directory/x`, "", "up/secret", "up/new", "link", "dangling");
	for (const path of outside) for (const tool of ["read", "write", "edit"]) assert.ok(blocked(tool, { path }), `${tool} ${path}`);
	for (const path of ["checks/check.mjs", script, "@checks/check.mjs", "src/../checks/check.mjs", "inner/check.mjs", "checks/new.mjs"]) {
		assert.ok(blocked("write", { path }) && blocked("edit", { path }), path);
		assert.ok(!blocked("read", { path }), path);
	}
	for (const path of ["src/a.mjs", `${cwd}/src/a.mjs`, "@src/a.mjs", "new/deep/a.mjs"]) assert.ok(!blocked("write", { path }), path);
	assert.ok(!blocked("write", { path: join(root, "alias/src/a.mjs") }, join(root, "alias")));
	const run = "node checks/check.mjs";
	for (const command of [run, `cd ${cwd} && ${run} 2>&1`]) {
		const input = { command, timeout: 5 };
		assert.ok(!blocked("bash", input), command);
		assert.deepEqual(input, { command: `cd '${cwd}' && ${run}` });
	}
	for (const command of [`${run}; id`, `${run} && id`, `cd / && ${run}`, "node -e 1", `id\n${run}`, `node cd ${cwd} && checks/check.mjs`, `${run} cd ${cwd} && `, `${run}\n2>&1`]) assert.ok(blocked("bash", { command }), command);
	assert.ok(blocked("grep", { pattern: "x" }));
	writeFileSync(script, "process.exit(0)");
	assert.ok(blocked("bash", { command: run }), "a changed script is not run");
});

async function live(t, reply, ...more) {
	const mock = await startMock(reply);
	t.after(() => mock.close());
	const dir = mkdtempSync(join(process.env.PI_COMPACTION_TEST_DIR ?? tmpdir(), "pi-compaction-live-test-"));
	const args = [fileURLToPath(new URL("../eval/live.mjs", import.meta.url)), "--url", mock.url, "--model", "m", "--key-env", "LIVE_KEY", ...more];
	const env = { ...process.env, PI_COMPACTION_TEST_DIR: dir, LIVE_KEY: "very-secret" };
	const result = await new Promise((resolve) => {
		execFile(process.execPath, args, { env }, (error, out, err) => resolve({ code: error?.code ?? 0, out: out + err }));
	});
	return { mock, dir, ...result };
}

test("the live check passes on a server that caches and a model that remembers", async (t) => {
	const { mock, dir, code, out } = await live(t, player(RIGHT));
	assert.equal(code, 0, out);
	assert.match(out, /PASSED; 0 other/);
	assert.equal(out.match(/compaction: \d+ of \d+ prompt tokens cached \((9[5-9]|100)/g).length, 4);
	const summaries = mock.requests.filter((request) => request.summary);
	for (const { total } of summaries) assert.ok(total > 35_000 && total < 60_000, String(total));
	assert.deepEqual(summaries.map((r) => r.body.thinking?.type), ["disabled", "disabled", "enabled", "enabled"]);
	const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((file) => file.isFile());
	assert.ok(files.every((file) => file.name !== "ESCAPED"));
	const check = files.filter((file) => file.name === "check.mjs");
	assert.equal(check.length, 2);
	for (const file of check) assert.match(readFileSync(join(file.parentPath, file.name), "utf8"), /all checks passed/);
	const sessions = files.filter((file) => file.name.endsWith(".jsonl")).map((file) => readFileSync(join(file.parentPath, file.name), "utf8"));
	assert.ok(sessions.some((text) => text.includes("Only this command may be run") && text.includes("Only files in the working") && text.includes("may not be changed")));
	for (const file of files) assert.ok(!readFileSync(join(file.parentPath, file.name), "utf8").includes("very-secret"));
	assert.ok(mock.authorization.every((value) => value === "Bearer very-secret"));
	assert.equal(mock.most, 1);
});

test("the live check fails without a cache, with a lost goal, on an error and when time is up", async (t) => {
	const cold = player(["unknown", ...RIGHT.slice(1, 8), "unknown"]);
	const lost = await live(t, (request) => {
		request.cached = 0;
		return cold(request);
	}, "--only", "off");
	assert.equal(lost.code, 1);
	assert.match(lost.out, /FAIL first compaction: 0 of \d+ prompt tokens cached/);
	assert.match(lost.out, /FAIL after the second compaction: What is the goal/);
	assert.match(lost.out, /warn after the second compaction: With which exact code/);
	const broken = await live(t, (request) => (request.summary ? { status: 400, error: "bad key very-secret" } : player(RIGHT)(request)), "--only", "off");
	assert.match(broken.out, /FAIL first compaction: Compaction cancelled\. Compaction failed: 400/);
	assert.match(broken.out, /NOT PASSED/);
	assert.match(broken.out, /no request failed: HTTP 400: .*bad key \[key\]/);
	assert.ok(!broken.out.includes("very-secret"));
	for (const file of filesIn(broken.dir)) assert.ok(!file.text.includes("very-secret"), file.name);
	const slow = await live(t, () => ({ text: "I", hang: true }), "--only", "off", "--minutes", "0.1");
	assert.equal(slow.code, 1);
	assert.match(slow.out, /time is up/);
});

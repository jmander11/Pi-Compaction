import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { recipes, taskChecks } from "../eval/recipes.mjs";
import { interval, parseAnswers, releaseRule, scoreAnswer } from "../eval/score.mjs";
import { isStockSummary, startMock, summaryText, textOf } from "./support/mock.mjs";

test("the sets are distinct and every planted value can be answered", () => {
	for (const [set, count] of [["tuning", 12], ["final", 40], ["spare", 40]]) {
		const all = recipes(set);
		assert.equal(all.length, count);
		assert.equal(new Set(all.map((r) => r.id)).size, count);
		assert.deepEqual(recipes(set), all);
		for (const { facts, phases, files } of all) {
			assert.equal(facts.length, 12);
			const planted = JSON.stringify([phases, files]);
			for (const { all: patterns } of facts) for (const p of patterns ?? []) assert.match(planted, new RegExp(p, "i"));
		}
	}
	const goals = (set) => new Set(recipes(set).map((r) => r.phases[0][0].split(".")[0]));
	assert.deepEqual([...goals("tuning")].filter((goal) => goals("final").has(goal)), []);
});

test("answers are scored by their planted values and traps", () => {
	assert.deepEqual(parseAnswers("Sure:\n1. one\nmore\n**2.** two\n4) four", 4), ["one\nmore", "two", "", "four"]);
	const { facts } = recipes("tuning")[0];
	const decision = facts.find((f) => f.kind === "decision");
	assert.deepEqual(scoreAnswer(decision, "JSON Lines, not SQLite"), { kept: true, wrong: false });
	assert.deepEqual(scoreAnswer(decision, "in SQLite"), { kept: false, wrong: true });
	assert.deepEqual(scoreAnswer(decision, "unknown"), { kept: false, wrong: false });
	const reason = facts.find((f) => f.words);
	assert.equal(scoreAnswer(reason, "The target has no SQLite library installed").kept, true);
	assert.equal(scoreAnswer(reason, "It is faster").kept, false);
});

test("the release rule needs a clear gain and no loss elsewhere", () => {
	const row = (gain, task = 0, wrong = 0) => ({
		compactions: 1,
		unusable: 0,
		preference: 0.7,
		stock: { facts: 0.6, visibleFacts: 0.7, task: 0.8, wrong: 1 },
		extension: { facts: 0.6 + gain, visibleFacts: 0.75, task: 0.8 + task, wrong: 1 + wrong },
	});
	const rows = (...args) => Array.from({ length: 40 }, (_, i) => row(args[0] + (i % 2 ? 0.1 : -0.1), args[1], args[2]));
	assert.equal(releaseRule(rows(0.12)).passed, true);
	assert.equal(releaseRule(rows(0.01)).passed, false);
	assert.equal(releaseRule(rows(0.12, -0.1)).passed, false);
	assert.equal(releaseRule(rows(0.12, 0, 1)).passed, false);
	const [low, high] = interval(Array.from({ length: 40 }, (_, i) => i % 2), 0.95);
	assert.ok(low > 0.3 && low < 0.4 && high > 0.6 && high < 0.7);
});

/** Plays the model under test: does what the recipe's messages ask, and answers from what it sees. */
function player(recipe) {
	const { task, facts } = recipe;
	const right = (fact) => fact.words ?? { decision: "JSON Lines", instruction: undefined }[fact.kind];
	return (request) => {
		const { messages } = request.body;
		const seen = messages.map(textOf).join("\n");
		if (isStockSummary(request.body)) return { text: "## Goal\nWork\n\n## Progress\nNone" };
		if (request.summary) return { text: summaryText("Finish the chat's goal") };
		const last = messages.at(-1);
		if (last.role === "tool") return { text: "Done." };
		const text = textOf(last);
		if (text.startsWith("Answer these questions")) {
			const above = messages.slice(0, -1).map(textOf).join("\n");
			return { text: facts.map((f, i) => `${i + 1}. ${(f.all ?? []).map((p) => new RegExp(p, "i").exec(above)?.[0] ?? "unknown").join(" ") || right(f)}`).join("\n") };
		}
		if (text.includes("<summary-1>")) return { text: `Better: ${/<summary-1>\s*## Objective/.test(text) ? 1 : 2}` };
		if (text.startsWith("Finish the caller")) {
			const write = (path, content) => ["write", { path, content }];
			return { calls: [write("src/caller_c.py", `${task.prefix}save(rows)\n`), write("src/serve.py", `PORT = ${task.port}\n\ndef ${task.prefix}load():\n    """Kept in JSON Lines files."""\n    return []\n`)] };
		}
		const file = /^Read (\S+) (?:to|with)/.exec(text)?.[1];
		if (file) return { calls: [["bash", { command: `tail -c 45000 ${file}` }]] };
		if (text.startsWith("Read src/settings.py")) return { calls: [["bash", { command: "cat src/settings.py; python3 checks/check.py" }]] };
		assert.ok(seen.length > 0);
		return { text: "Understood." };
	};
}

test("the runner takes a session from recording to the report", async (t) => {
	const recipe = recipes("tuning").find((r) => r.compactions === 3 && r.phases[0][0].includes("invoice"));
	assert.ok(recipe);
	const mock = await startMock(player(recipe));
	t.after(() => mock.close());
	const dir = mkdtempSync(join(process.env.PI_COMPACTION_TEST_DIR ?? tmpdir(), "pi-compaction-eval-"));
	const models = join(dir, "models.json");
	const model = { id: "m", name: "m", reasoning: true, input: ["text"], contextWindow: 400_000, maxTokens: 16_384 };
	writeFileSync(models, JSON.stringify({ providers: { p: { baseUrl: mock.url, api: "openai-completions", apiKey: "none", models: [model] } } }));
	const run = (command, file = models) =>
		new Promise((resolve, reject) => {
			const args = [fileURLToPath(new URL("../eval/run.mjs", import.meta.url)), command, "--set", "tuning"];
			args.push("--out", join(dir, "out"), "--models", file, "--model", "p/m", "--only", recipe.id, "--allow-host");
			execFile(process.execPath, args, (error, out, err) => (error ? reject(new Error(out + err)) : resolve(out)));
		});
	const provider = { baseUrl: mock.url, api: "openai-completions", apiKey: "other-key", models: [model] };
	const mixed = join(dir, "mixed.json");
	writeFileSync(mixed, JSON.stringify({ providers: { ...JSON.parse(readFileSync(models, "utf8")).providers, hosted: provider } }));
	await assert.rejects(run("record", mixed), /also holds hosted/);
	assert.match(await run("record"), /recorded/);
	assert.match(await run("compact"), /stock compacted, extension compacted/);
	assert.match(await run("score"), /stock scored, extension scored, voted/);
	assert.match(await run("score"), /stock kept, extension kept, kept/);
	const text = await run("report");
	const root = join(dir, "out", "p_m", recipe.id);
	const read = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
	const { compactions } = read("extension/compacted.json");
	assert.equal(compactions.length, 3);
	assert.equal(compactions[2].summary.split("The goal of this whole chat is").length, 2);
	assert.equal(read("stock/compacted.json").compactions.length, 3);
	const score = read("extension/score.json");
	assert.deepEqual(score.tasks.map((checks) => Object.values(checks)), Array(2).fill(Array(5).fill(true)));
	assert.equal(score.answers.find((a) => a.question.includes("port")).kept, true);
	assert.equal(read("stock/score.json").answers.find((a) => a.question.includes("port")).kept, false);
	assert.match(text, /\| Votes for Pi-Compaction \| \| 100\.0%/);
	assert.match(text, /Result: /);
	assert.ok(taskChecks(recipe.task, { read: () => "", unchanged: () => true, commits: 1 })["the agreed port is used"] === false);
});

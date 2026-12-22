#!/usr/bin/env node
// The quality comparison with stock pi: records sessions, compacts copies of them with both
// methods, and scores the results. See README.md, "Comparing with stock pi".

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Pi, sessionEntries } from "./pi-rpc.mjs";
import { recipes, taskChecks } from "./recipes.mjs";
import { interval, mean, parseAnswers, releaseRule, scoreAnswer } from "./score.mjs";

const EXTENSION = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const ARMS = ["stock", "extension"];
const TASK_RUNS = 2;
const VOTES = 3;
/** Stands for the working directory in stored sessions, so that a copy never names another one's files. */
const WORK = "/EVAL-WORK";
const USAGE = `Usage: node eval/run.mjs <record|compact|score|report> --set tuning|final|spare --out DIR
  --models FILE     a pi models file that holds only the test server (and the judge's)
  --model P/ID      the model under test
  --judge P/ID      the model that votes (default: the model under test)
  --parallel N      sessions at once (default 1)
  --only TEXT       only sessions whose name contains TEXT
  --allow-host      run outside a container; the model runs shell commands`;

const { values: options, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		set: { type: "string" },
		out: { type: "string" },
		models: { type: "string" },
		model: { type: "string" },
		judge: { type: "string" },
		parallel: { type: "string", default: "1" },
		only: { type: "string", default: "" },
		"allow-host": { type: "boolean", default: false },
	},
});

const providerOf = (model) => model.split("/")[0];
/**
 * The models file of one pi process: only the server it uses. The model's shell can read this file
 * and `--models` itself, so a file with other servers, and so perhaps other keys, is refused.
 */
function modelsFor(model) {
	const { providers } = readJson(options.models);
	const used = new Set([options.model, options.judge ?? options.model].map(providerOf));
	const others = Object.keys(providers).filter((name) => !used.has(name));
	if (others.length > 0) throw new Error(`${options.models} also holds ${others.join(", ")}: use a file with only the test server`);
	const provider = providers[providerOf(model)];
	if (!provider) throw new Error(`${options.models} does not hold ${providerOf(model)}`);
	return { providers: { [providerOf(model)]: provider } };
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
/** Results are complete or absent, so an interrupted run can simply be started again. */
function writeJson(file, value) {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(`${file}.part`, JSON.stringify(value, null, "\t"));
	renameSync(`${file}.part`, file);
}
const lastText = (file) => {
	const reply = sessionEntries(file).findLast((e) => e.type === "message" && e.message.role === "assistant");
	const { content, stopReason, errorMessage } = reply?.message ?? {};
	if (stopReason === "error") throw new Error(`the model failed: ${errorMessage}`);
	return (content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");
};
const git = (cwd, ...args) =>
	execFileSync("git", ["-c", "user.name=eval", "-c", "user.email=eval@example.invalid", ...args], { cwd, encoding: "utf8" });

class Run {
	constructor(recipe) {
		this.recipe = recipe;
		this.dir = join(resolve(options.out), slug(options.model), recipe.id);
		this.session = join(this.dir, "session.jsonl");
		this.work = join(this.dir, "work");
	}

	/** A pi process in a directory of its own, on a copy of a session and of the repository. */
	pi(name, { session, work, ...more } = {}) {
		const root = join(this.dir, name);
		const cwd = join(root, "work");
		mkdirSync(root, { recursive: true });
		if (work) cpSync(work, cwd, { recursive: true });
		let copy;
		if (session) {
			copy = join(root, "session.jsonl");
			writeFileSync(copy, readFileSync(session, "utf8").replaceAll(WORK, cwd));
		}
		const pi = new Pi({
			root,
			cwd,
			models: modelsFor(more.model ?? options.model),
			settings: { compaction: { enabled: false } },
			model: options.model,
			thinking: this.recipe.thinking,
			...(copy ? { session: copy } : {}),
			...more,
		});
		return { pi, cwd, session: copy };
	}

	async record() {
		if (existsSync(join(this.dir, "recorded.json"))) return "kept";
		const { files, phases } = this.recipe;
		const source = join(this.dir, "source");
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(source, path)), { recursive: true });
			writeFileSync(join(source, path), text);
		}
		if (!existsSync(join(source, ".git"))) git(source, "init", "-q");
		git(source, "add", "-A");
		git(source, "commit", "-q", "--allow-empty", "-m", "start");
		const { pi, cwd } = this.pi(`record-${Date.now()}`, { work: source });
		const ends = [];
		try {
			for (const phase of phases) {
				for (const message of phase) await pi.prompt(message, { timeoutMs: 1_800_000 });
				ends.push(sessionEntries(await pi.sessionFile()).at(-1).id);
			}
			const file = await pi.sessionFile();
			lastText(file);
			writeFileSync(this.session, readFileSync(file, "utf8").replaceAll(cwd, WORK));
		} finally {
			await pi.stop();
		}
		cpSync(cwd, this.work, { recursive: true });
		const missing = missingFacts(this.recipe, sessionEntries(this.session));
		if (missing.length > 0) throw new Error(`planted facts are missing: ${missing.join("; ")}. Move the directory away and record again`);
		writeJson(join(this.dir, "recorded.json"), { ends, commits: Number(git(source, "rev-list", "--count", "HEAD")) });
		return "recorded";
	}

	/**
	 * Compacts a copy of the recorded session with one method. For repeated compaction the recorded
	 * phases are appended one after another, so that both methods see the same conversation.
	 */
	async compact(arm) {
		const result = join(this.dir, arm, "compacted.json");
		if (existsSync(result)) return "kept";
		const { ends } = readJson(join(this.dir, "recorded.json"));
		const [header, ...lines] = readFileSync(this.session, "utf8").trimEnd().split("\n");
		const entries = lines.map((line) => JSON.parse(line));
		const cuts = (this.recipe.compactions === 1 ? ends.slice(-1) : ends).map((id) => entries.findIndex((e) => e.id === id) + 1);
		const file = join(this.dir, arm, "input.jsonl");
		mkdirSync(dirname(file), { recursive: true });
		const compactions = [];
		let text = `${header}\n`;
		let leaf = null;
		let from = 0;
		for (const [n, to] of cuts.entries()) {
			for (const entry of entries.slice(from, to)) {
				const next = { ...entry, parentId: from > 0 && entry === entries[from] ? leaf : entry.parentId };
				// After a compaction the recorded token counts are those of a longer conversation.
				if (n > 0 && next.message?.usage) {
					const none = Object.fromEntries(Object.keys(next.message.usage).map((key) => [key, 0]));
					next.message = { ...next.message, usage: { ...none, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: Date.now() };
				}
				text += `${JSON.stringify(next)}\n`;
			}
			from = to;
			writeFileSync(file, text);
			const started = Date.now();
			const { pi, cwd, session } = this.pi(`${arm}/step-${n + 1}-${started}`, {
				session: file,
				work: this.work,
				extensions: arm === "extension" ? [EXTENSION] : [],
			});
			try {
				await pi.send({ type: "compact" });
			} catch (error) {
				const notes = pi.events.filter((e) => e.method === "notify").map((e) => e.message);
				writeJson(result, { failed: `${error.message} ${notes.join(" ")}`.trim(), compactions });
				return "failed";
			} finally {
				await pi.stop();
			}
			const entry = sessionEntries(session).findLast((e) => e.type === "compaction");
			compactions.push({
				summary: entry.summary.replaceAll(cwd, WORK),
				kept: entry.firstKeptEntryId,
				usage: entry.usage,
				requests: entry.details?.piCompaction?.requests ?? 1,
				seconds: (Date.now() - started) / 1000,
			});
			text = readFileSync(session, "utf8").replaceAll(cwd, WORK);
			leaf = sessionEntries(session).at(-1).id;
		}
		writeFileSync(join(this.dir, arm, "compacted.jsonl"), text);
		writeJson(result, { compactions });
		return "compacted";
	}

	async score(arm) {
		const result = join(this.dir, arm, "score.json");
		if (existsSync(result)) return "kept";
		const compacted = readJson(join(this.dir, arm, "compacted.json"));
		if (compacted.failed) {
			writeJson(result, { failed: compacted.failed });
			return "failed";
		}
		const session = join(this.dir, arm, "compacted.jsonl");
		const { facts, task } = this.recipe;
		const questions = facts.map((fact, i) => `${i + 1}. ${fact.question}`).join("\n");
		const ask = `Answer these questions about our conversation from what you can see above. Do not use tools. Answer with the number and a short answer, one per line. Write "unknown" when the answer is not above; do not guess.\n\n${questions}`;
		const reply = await this.#once(`${arm}/facts-${Date.now()}`, ask, { session, work: this.work });
		const answers = parseAnswers(reply, facts.length);
		const { commits } = readJson(join(this.dir, "recorded.json"));
		const tasks = [];
		for (let i = 0; i < TASK_RUNS; i++) {
			const { pi, cwd } = this.pi(`${arm}/task-${i + 1}-${Date.now()}`, { session, work: this.work });
			try {
				await pi.prompt(task.prompt, { timeoutMs: 1_800_000 });
			} finally {
				await pi.stop();
			}
			const checks = taskChecks(task, {
				read: (path) => (existsSync(join(cwd, path)) ? readFileSync(join(cwd, path), "utf8") : ""),
				unchanged: (path) => git(cwd, "status", "--porcelain", "--", path).trim() === "",
				commits: Number(git(cwd, "rev-list", "--count", "HEAD")) - commits + 1,
			});
			tasks.push(checks);
		}
		writeJson(result, { answers: facts.map((fact, i) => ({ ...fact, answer: answers[i], ...scoreAnswer(fact, answers[i]) })), tasks });
		return "scored";
	}

	/** Votes between the two final summaries by a model that sees the whole recorded conversation. */
	async vote() {
		const result = join(this.dir, "votes.json");
		if (existsSync(result)) return "kept";
		const compacted = ARMS.map((arm) => readJson(join(this.dir, arm, "compacted.json")));
		if (compacted.some((c) => c.failed)) return "skipped";
		const [stock, extension] = compacted.map((c) => c.compactions.at(-1).summary);
		const votes = [];
		for (let i = 0; i < VOTES; i++) {
			const swapped = i % 2 === 1;
			const [one, two] = swapped ? [extension, stock] : [stock, extension];
			const ask = `Do not go on with the task and do not use tools. The conversation above will be cut down: only a summary of it and its newest messages stay. Which of these two summaries would you rather continue the work from? Judge by whether the user's goal, rules, decisions and the exact state are right and complete, not by length or style.\n\n<summary-1>\n${one}\n</summary-1>\n\n<summary-2>\n${two}\n</summary-2>\n\nThen list every statement in either summary that the conversation contradicts or does not show. End with one line: "Better: 1", "Better: 2" or "Better: equal".`;
			const model = options.judge ?? options.model;
			const reply = await this.#once(`votes/${i + 1}-${Date.now()}`, ask, { session: this.session, work: this.work, model });
			const choice = [...reply.matchAll(/Better:\s*\**\s*(1|2|equal)/gi)].at(-1)?.[1].toLowerCase();
			const forExtension = choice === "equal" ? 0.5 : choice === undefined ? null : (choice === "1") === swapped ? 1 : 0;
			votes.push({ extensionFirst: swapped, forExtension, reply });
		}
		writeJson(result, votes);
		return "voted";
	}

	async #once(name, message, more) {
		const { pi, session } = this.pi(name, more);
		try {
			await pi.prompt(message, { timeoutMs: 1_800_000 });
			return lastText(session);
		} finally {
			await pi.stop();
		}
	}

	/** One row of the report; undefined while something is missing. */
	row() {
		const [stock, extension] = ARMS.map((arm) => {
			const file = join(this.dir, arm, "score.json");
			if (!existsSync(file)) return undefined;
			const score = readJson(file);
			// A compaction that failed gave the user no summary: it counts as nothing kept.
			if (score.failed) return { failed: true, facts: 0, visibleFacts: 0, task: 0, wrong: 0 };
			const share = (list) => mean(list.map((a) => (a.kept ? 1 : 0)));
			const { compactions } = readJson(join(this.dir, arm, "compacted.json"));
			return {
				failed: false,
				facts: share(score.answers),
				visibleFacts: share(score.answers.filter((a) => !a.hidden)),
				wrong: score.answers.filter((a) => a.wrong).length,
				task: mean(score.tasks.flatMap((checks) => Object.values(checks).map(Number))),
				chars: mean(compactions.map((c) => c.summary.length)),
				seconds: mean(compactions.map((c) => c.seconds)),
				newTokens: mean(compactions.map((c) => c.usage?.input ?? Number.NaN)),
				kinds: score.answers,
			};
		});
		if (!stock || !extension) return undefined;
		const votes = existsSync(join(this.dir, "votes.json")) ? readJson(join(this.dir, "votes.json")) : [];
		const counted = votes.map((vote) => vote.forExtension).filter((vote) => vote !== null);
		return {
			id: this.recipe.id,
			compactions: this.recipe.compactions,
			stock,
			extension,
			preference: counted.length > 0 ? mean(counted) : Number.NaN,
			unusable: extension.failed ? 1 : 0,
		};
	}
}

/** Planted values that do not occur in the recorded conversation: the model did not do what it was asked. */
function missingFacts(recipe, entries) {
	const text = JSON.stringify(entries.filter((entry) => entry.type === "message"));
	return recipe.facts
		.filter((fact) => fact.all?.some((pattern) => !new RegExp(pattern, "i").test(text)))
		.map((fact) => fact.question);
}

const slug = (text) => text.replace(/[^\w.-]+/g, "_");

async function each(runs, parallel, work) {
	const left = [...runs];
	let failed = 0;
	const worker = async () => {
		for (let run = left.shift(); run; run = left.shift()) {
			const started = Date.now();
			try {
				const outcome = await work(run);
				console.log(`${run.recipe.id}: ${outcome} (${Math.round((Date.now() - started) / 1000)} s)`);
			} catch (error) {
				failed += 1;
				console.error(`${run.recipe.id}: ${error.message}`);
			}
		}
	};
	await Promise.all(Array.from({ length: parallel }, worker));
	if (failed > 0) process.exitCode = 1;
}

function report(runs) {
	const rows = runs.map((run) => run.row()).filter((row) => row !== undefined);
	if (rows.length === 0) throw new Error("no session is scored yet");
	const { checks, passed, gains } = releaseRule(rows);
	const percent = (value) => `${(100 * value).toFixed(1)}%`;
	const plain = (value) => value.toFixed(2);
	const both = (name, show) => ARMS.map((arm) => show(mean(rows.map((row) => row[arm][name]).filter(Number.isFinite)))).join(" | ");
	const spread = (values, show, level = 0.95) => `${show(mean(values))} (${interval(values, level).map(show).join(" to ")})`;
	const kinds = [...new Set(rows.flatMap((row) => (row.stock.kinds ?? []).map((a) => a.kind)))];
	const kind = (arm, name) =>
		percent(mean(rows.flatMap((row) => (row[arm].kinds ?? []).filter((a) => a.kind === name).map((a) => Number(a.kept)))));
	const lines = [
		`# ${options.set}: ${options.model}, ${rows.length} of ${runs.length} sessions`,
		"",
		"| Measure | Stock pi | Pi-Compaction | Difference (interval) |",
		"|---|---:|---:|---:|",
		`| Facts kept | ${both("facts", percent)} | ${spread(gains.facts, percent, 0.975)} |`,
		...kinds.map((name) => `| - ${name} | ${ARMS.map((arm) => kind(arm, name)).join(" | ")} | |`),
		`| Facts kept, visible to pi's summary | ${both("visibleFacts", percent)} | |`,
		`| Follow-up task | ${both("task", percent)} | ${spread(gains.task, percent, 0.975)} |`,
		`| False statements per session | ${both("wrong", plain)} | ${spread(gains.wrong, plain)} |`,
		`| Votes for Pi-Compaction | | ${gains.preference.length > 0 ? spread(gains.preference, percent) : "none"} | |`,
		`| Failed compactions, counted as nothing kept | ${ARMS.map((arm) => rows.filter((row) => row[arm].failed).length).join(" | ")} | |`,
		`| Summary characters | ${both("chars", (v) => v.toFixed(0))} | |`,
		`| Uncached prompt tokens | ${both("newTokens", (v) => v.toFixed(0))} | |`,
		`| Seconds, with starting pi | ${both("seconds", (v) => v.toFixed(1))} | |`,
		"",
		"| Release rule | |",
		"|---|---|",
		...Object.entries(checks).map(([name, ok]) => `| ${name} | ${ok ? "yes" : "NO"} |`),
		"",
		`Result: ${rows.length < runs.length ? "incomplete; " : ""}${passed ? "passed" : "not passed"}`,
	];
	console.log(lines.join("\n"));
}

async function main() {
	const [command] = positionals;
	const needsModel = command !== "report";
	const known = ["record", "compact", "score", "report"].includes(command);
	if (!known || !options.set || !options.out || !options.model || (needsModel && !options.models)) {
		console.error(USAGE);
		process.exitCode = 2;
		return;
	}
	const contained = existsSync("/.dockerenv") || existsSync("/run/.containerenv");
	if (needsModel && !contained && !options["allow-host"]) {
		throw new Error("the model runs shell commands: use a container, or pass --allow-host");
	}
	if (needsModel) for (const model of [options.model, options.judge ?? options.model]) modelsFor(model);
	const runs = recipes(options.set)
		.filter((recipe) => recipe.id.includes(options.only))
		.map((recipe) => new Run(recipe));
	if (command === "report") return report(runs);
	await each(runs, Number(options.parallel), async (run) => {
		if (command === "record") return run.record();
		const outcomes = [];
		for (const arm of ARMS) outcomes.push(`${arm} ${await run[command](arm)}`);
		if (command === "score") outcomes.push(await run.vote());
		return outcomes.join(", ");
	});
}

main().catch((error) => {
	console.error(error.message);
	process.exitCode = 1;
});

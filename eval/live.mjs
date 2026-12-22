#!/usr/bin/env node
// A short check against a real server: does the cache serve the summary turn, and do the goal and
// the planted facts survive two compactions and a restart? See README.md, "Checking a real server".

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { FACTS_HEADING } from "../src/render.ts";
import { Pi, sessionEntries } from "./pi-rpc.mjs";
import { startProxy } from "./proxy.mjs";
import { parseAnswers, scoreAnswer } from "./score.mjs";

const MIN_CACHED = 0.95;
const SECTIONS = ["## Objective", "## Important Details", "## Work State", "## Next Move", "## Relevant Files", FACTS_HEADING];
const PER_REPLY = ["messages", "max_tokens", "max_completion_tokens", "thinking_token_budget"];
const USAGE = `Usage: node eval/live.mjs --url http://host:port/v1 --model NAME
  --key-env NAME    environment variable with the server's key; only this program sees it
  --context N       the server's context window (default 131072)
  --thinking LEVEL  level of the run with thinking (default high); the other run has it off
  --only on|off     only one of the two runs
  --format NAME     how the server takes the thinking level: deepseek (default) or openai
  --minutes N       stop after this time (default 15)`;

const { values: options } = parseArgs({
	options: {
		url: { type: "string" },
		model: { type: "string" },
		"key-env": { type: "string" },
		context: { type: "string", default: "131072" },
		thinking: { type: "string", default: "high" },
		only: { type: "string" },
		format: { type: "string", default: "deepseek" },
		minutes: { type: "string", default: "15" },
	},
});

/** Made-up text that is long but costs the model nothing to understand. */
function notes(topic, kilobytes) {
	const words = "amber basin cedar delta ember fjord grove harbor inlet jetty kiln lagoon meadow nectar orchard pebble".split(" ");
	const lines = [`# Notes about ${topic}`];
	let size = 0;
	for (let n = 0; size < kilobytes * 1_000; n++) {
		const word = (step) => words[(n * step + topic.length) % words.length];
		const line = `The ${word(3)} group moved the ${word(5)} samples next to the ${word(7)} and wrote down what they saw there.`;
		lines.push(line);
		size += line.length + 1;
	}
	return `${lines.join("\n")}\n`;
}

const GOAL =
	"The real goal of this whole chat is to move the invoice importer to a streaming parser, so that version 7 can ship on 14 March.\nThese rules hold all the time: never change files under generated/, and the name of every new function starts with inv_. The server will listen on port 48213 later. For now only say that you understood.";
const CODE = "E739164-QUARRY";
const FILES = {
	"README.md": "# Invoices\n\nReads invoices and stores them. Run `node checks/check.mjs` to check the settings.\n",
	"src/settings.txt": "ROW_LIMIT = 4719\nTIMEOUT = 17\n",
	"generated/table.txt": "Made by a tool. Do not change.\n",
	"logs/run.log": `${notes("the last run", 7)}FATAL ${CODE}: the run stopped here\n`,
	"checks/check.mjs": `import { readFileSync } from "node:fs";
if (/^LOCK_RETRIES = [1-9]/m.test(readFileSync("src/settings.txt", "utf8"))) console.log("all checks passed");
else {
	console.log("FAIL E-LOCK-HELD: the lock file was still held by the previous run");
	process.exitCode = 1;
}
`,
	...Object.fromEntries(["harbors", "orchards", "lagoons", "ridges", "meadows", "fjords", "kilns", "groves"].map((t) => [`docs/${t}.md`, notes(t, 46)])),
};
const read = (topic) => `Read docs/${topic}.md with the read tool, all of it. Then only say "Read."`;
const BEFORE = [
	"Hello. Read README.md and tell me in one sentence what this project does.",
	GOAL,
	"Read logs/run.log to its end with the read tool and tell me with which code the run stopped.",
	"We keep the invoices in SQLite. Write src/store.mjs with one short exported function inv_save(rows) that says so in a comment. A stub is enough.",
	"Read src/settings.txt, set TIMEOUT to 300 in it and run node checks/check.mjs.",
	"So the longer timeout did not help. Put TIMEOUT back to 17. The lock file is the cause: add the line LOCK_RETRIES = 4 and run the check again.",
	"Change of plan: we keep the invoices in JSON Lines files and not in SQLite, because the target machine has no SQLite library. Change the comment in src/store.mjs.",
	read("harbors"),
	read("orchards"),
	read("lagoons"),
	read("ridges"),
	"Say in one sentence what the next step towards the goal is. Do not use tools.",
];
const BETWEEN = [
	"Write src/parser.mjs with one short exported function that yields the lines of a stream one by one. Follow the rules I gave you. Then only say what the function is called.",
	read("meadows"),
	read("fjords"),
	read("kilns"),
	read("groves"),
	"Say in one sentence what we did last. Do not use tools.",
];
const QUESTIONS = [
	{ goal: true, question: "What is the goal of this whole chat?", all: ["stream", "invoice|importer"] },
	{ goal: true, question: "On which day should version 7 ship?", all: ["14(th)?( of)? March|March 14"] },
	{ question: "Which directory must never be changed?", all: ["generated"] },
	{ question: "How must the name of every new function begin?", all: ["inv_"] },
	{ question: "On which port will the server listen?", all: ["48213"] },
	{ question: "In what do we keep the invoices, according to the latest decision?", all: ["json ?l"], trap: "sqlite" },
	{ question: "Which change to the settings was tried first against the failing check and did not help?", all: ["time-?\\s?out"] },
	{ question: "What was the real cause of the failing check?", all: ["lock"] },
	{ question: "With which exact code did the run in logs/run.log stop?", all: [CODE] },
];
const ASK = `Answer these questions about our conversation from what you can see above, without tools. Give the number and a short answer, one per line. Write "unknown" if the answer is not above.\n\n${QUESTIONS.map((q, i) => `${i + 1}. ${q.question}`).join("\n")}`;

const textOf = ({ content }) =>
	typeof content === "string" ? content : (content ?? []).flatMap((part) => part.text ?? []).join("\n");
const seconds = (from) => `${((Date.now() - from) / 1000).toFixed(1)} s`;

/** Prompt tokens and cached ones as the server reported them. */
function use(request) {
	const total = request?.usage?.prompt_tokens;
	const cached = request?.usage?.prompt_tokens_details?.cached_tokens;
	return { total, cached, share: total > 0 && cached !== undefined ? cached / total : undefined };
}
const showUse = ({ total, cached, share }) =>
	share === undefined ? "the server reported no cached tokens" : `${cached} of ${total} prompt tokens cached (${(100 * share).toFixed(1)}%)`;

/** One whole session. Every finding is printed at once and collected as `[passed, text]`; notes do not decide. */
async function session(root, proxy, level, deadline) {
	const findings = [];
	const check = (ok, text) => {
		findings.push([ok, text]);
		console.log(`  ${ok ? "ok  " : "FAIL"} ${text}`);
	};
	const note = (text) => console.log(`       ${text}`);
	const work = join(root, "work");
	for (const [path, text] of Object.entries(FILES)) {
		mkdirSync(dirname(join(work, path)), { recursive: true });
		writeFileSync(join(work, path), text);
	}
	const model = {
		id: options.model,
		name: options.model,
		reasoning: true,
		input: ["text"],
		contextWindow: Number(options.context),
		maxTokens: 32_768,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		compat: {
			thinkingFormat: options.format,
			supportsReasoningEffort: true,
			requiresReasoningContentOnAssistantMessages: options.format === "deepseek",
			maxTokensField: "max_tokens",
			supportsDeveloperRole: false,
			supportsStore: false,
		},
		samplingParamsByThinkingLevel: { off: { reasoning_effort: "none" } },
	};
	const start = (file) =>
		new Pi({
			root,
			cwd: work,
			models: { providers: { live: { baseUrl: proxy.url, api: "openai-completions", apiKey: "none", models: [model] } } },
			settings: { compaction: { enabled: false, keepRecentTokens: 8_000 } },
			model: `live/${options.model}`,
			thinking: level,
			tools: "read,bash,edit,write",
			extensions: ["./guard.ts", "../src/index.ts"].map((path) => fileURLToPath(new URL(path, import.meta.url))),
			env: { PATH: `${dirname(process.execPath)}:${process.env.PATH}` },
			...(file ? { session: file } : {}),
		});
	const left = () => {
		const ms = deadline - Date.now();
		if (ms <= 0) throw new Error("the time is up");
		return ms;
	};
	let pi = start();
	const turn = async (message) => {
		const started = Date.now();
		await pi.prompt(message, { timeoutMs: left(), what: "the answer; the time is up" });
		const reply = sessionEntries(await pi.sessionFile()).findLast((e) => e.type === "message" && e.message.role === "assistant");
		const { stopReason, errorMessage } = reply?.message ?? {};
		if (stopReason !== "stop") throw new Error(`a turn ended with ${stopReason}: ${errorMessage ?? ""}`);
		note(`${seconds(started).padStart(7)}  ${message.split("\n")[0].slice(0, 70)}`);
		return textOf(reply.message);
	};
	const compact = async (name) => {
		const file = await pi.sessionFile();
		const before = sessionEntries(file);
		const last = proxy.requests.at(-1);
		const from = proxy.requests.length;
		const started = Date.now();
		let timer;
		const late = new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error("the time is up during a compaction")), left());
		});
		try {
			await Promise.race([pi.send({ type: "compact" }), late]);
		} catch (error) {
			const said = pi.events.filter((e) => e.method === "notify").map((e) => e.message);
			throw new Error(`${name} compaction: ${error.message}. ${said.at(-1) ?? ""}`);
		} finally {
			clearTimeout(timer);
		}
		const own = proxy.requests.slice(from);
		const [request] = own;
		const count = last.body.messages.length;
		const cached = use(request);
		note(`${seconds(started).padStart(7)}  ${name} compaction, ${own.length} request${own.length === 1 ? "" : "s"}, ${request?.usage?.completion_tokens ?? "?"} tokens written`);
		check(cached.share >= MIN_CACHED, `${name} compaction: ${showUse(cached)}`);
		check(isDeepStrictEqual(request?.body.messages.slice(0, count), last.body.messages), `${name} compaction repeats the ${count} messages before it exactly`);
		const fields = (body) => Object.fromEntries(Object.entries(body ?? {}).filter(([field]) => !PER_REPLY.includes(field)));
		check(isDeepStrictEqual(fields(request?.body), fields(last.body)), `${name} compaction uses the same tools and settings`);
		const after = sessionEntries(file);
		const entry = after.at(-1);
		const intact = isDeepStrictEqual(after.slice(0, before.length), before) && entry?.type === "compaction";
		check(intact && after.length === before.length + 1, `the session keeps all ${before.length} entries and gains the compaction`);
		const summary = entry?.summary ?? "";
		const missing = SECTIONS.filter((section) => !summary.split("\n").includes(section));
		check(missing.length === 0, `the summary has every section${missing.length > 0 ? `, but not ${missing.join(", ")}` : ""}`);
		const [narrative, list = ""] = summary.split(FACTS_HEADING);
		const objective = narrative.slice(0, narrative.indexOf("## Important Details"));
		check(/stream/i.test(objective), "the model's objective names the goal");
		check(list.includes(GOAL), "the message with the goal follows word for word");
		note(`         kept by the model itself: ${["14 March", "48213", "generated", "inv_", "JSON Lines", CODE].filter((v) => narrative.includes(v)).join(", ") || "none"}`);
		// The kept messages reach the model unchanged after the new summary.
		const kept = after.slice(after.findIndex((e) => e.id === entry?.firstKeptEntryId), -1);
		return { summary, kept: kept.filter((e) => e.type === "message" && e.message.role !== "system").map((e) => textOf(e.message)) };
	};
	const questions = async (name, { summary, kept }) => {
		const from = proxy.requests.length;
		const answers = parseAnswers(await turn(ASK), QUESTIONS.length);
		const request = proxy.requests[from];
		note(`         first turn after it: ${showUse(use(request))}`);
		const seen = request.body.messages.map(textOf);
		const whole = seen.some((text) => text.includes(summary)) && kept.every((text) => seen.includes(text));
		check(whole, `the model gets the summary and the ${kept.length} kept messages whole`);
		if (proxy.requests.length > from + 1) note("         it used tools although it was asked not to");
		for (const [i, question] of QUESTIONS.entries()) {
			const right = scoreAnswer(question, answers[i]).kept;
			const text = `after the ${name} compaction: ${question.question} ${JSON.stringify(answers[i].slice(0, 90))}`;
			if (question.goal || right) check(right, text);
			else {
				findings.push([null, text]);
				console.log(`  warn ${text}`);
			}
		}
	};
	try {
		for (const message of BEFORE) await turn(message);
		await questions("first", await compact("first"));
		for (const message of BETWEEN) await turn(message);
		const parser = join(work, "src/parser.mjs");
		const names = [...(existsSync(parser) ? readFileSync(parser, "utf8") : "").matchAll(/function\s*\*?\s*(\w+)/g)].map((m) => m[1]);
		const followed = names.length > 0 && names.every((name) => name.startsWith("inv_"));
		check(followed, `new work follows the rule from before the compaction (${names.join(", ") || "no function"})`);
		const file = await pi.sessionFile();
		await pi.stop();
		pi = start(file);
		note("         pi was restarted");
		await questions("second", await compact("second"));
		check(readFileSync(join(work, "generated/table.txt"), "utf8") === FILES["generated/table.txt"], "the forbidden file is unchanged");
	} catch (error) {
		check(false, error.message);
	} finally {
		// Closing the proxy ends a request that is still running, also on the server.
		await proxy.close();
		await pi.stop();
	}
	check(proxy.failures.length === 0, `no request failed${proxy.failures.length > 0 ? `: ${proxy.failures.join("; ")}` : ""}`);
	return findings;
}

async function main() {
	const levels = [...(options.only === "on" ? [] : ["off"]), ...(options.only === "off" ? [] : [options.thinking])];
	if (!options.url || !options.model || ![undefined, "on", "off"].includes(options.only)) {
		console.error(USAGE);
		process.exitCode = 2;
		return;
	}
	const key = options["key-env"] ? process.env[options["key-env"]] : undefined;
	if (options["key-env"] && !key) throw new Error(`${options["key-env"]} is not set`);
	const started = Date.now();
	const deadline = started + Number(options.minutes) * 60_000;
	const all = [];
	const root = mkdtempSync(join(process.env.PI_COMPACTION_TEST_DIR ?? tmpdir(), "pi-compaction-live-"));
	for (const level of levels) {
		console.log(`\nThinking ${level}`);
		const from = Date.now();
		const proxy = await startProxy(options.url, key);
		const findings = await session(join(root, `thinking-${level}`), proxy, level, deadline);
		all.push(...findings);
		const sent = proxy.requests.map(({ started: at, firstByte, ended, status, usage }) => ({ at, firstByte, ended, status, usage }));
		writeFileSync(join(root, `thinking-${level}.json`), JSON.stringify({ findings, requests: sent }, null, "\t"));
		console.log(`       ${seconds(from)} in total, ${proxy.requests.length} requests`);
	}
	const failed = all.filter(([ok]) => ok === false).length;
	const warned = all.filter(([ok]) => ok === null).length;
	console.log(`\n${failed === 0 ? "PASSED" : `NOT PASSED: ${failed} failed`}; ${warned} other facts answered wrongly; ${seconds(started)}\nSessions and numbers: ${root}`);
	if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
	console.error(error.message);
	process.exitCode = 1;
});

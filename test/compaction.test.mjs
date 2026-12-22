import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { sessionEntries } from "../eval/pi-rpc.mjs";
import { isStockSummary, summaryText, textOf } from "./support/mock.mjs";
import { setup, support } from "./support/setup.mjs";

const REQUESTS = "## User requests (verbatim, oldest first)";
const PER_REPLY = ["messages", "max_tokens", "ninfer"];

/** The summary request repeats the ordinary one before it exactly and only adds messages. */
function assertExtends(summary, ordinary) {
	const count = ordinary.body.messages.length;
	assert.deepEqual(summary.body.messages.slice(0, count), ordinary.body.messages);
	assert.ok(summary.body.messages.length > count);
	const fields = (body) => Object.fromEntries(Object.entries(body).filter(([key]) => !PER_REPLY.includes(key)));
	assert.deepEqual(fields(summary.body), fields(ordinary.body));
}

const summaries = (mock) => mock.requests.filter((request) => request.summary);
const ordinary = (mock) => mock.requests.filter((request) => !request.summary);
const compactions = (file) => sessionEntries(file).filter((entry) => entry.type === "compaction");
const notes = (pi) => pi.events.filter((e) => e.type === "extension_ui_request" && e.method === "notify").map((e) => e.message);
const neverStock = (mock) => assert.ok(!mock.requests.some((request) => isStockSummary(request.body)));

/** Answers summaries with a summary and everything else with `next`'s replies in turn. */
function replies(list, summary = () => ({ text: summaryText() })) {
	const left = [...list];
	return (request) => (request.summary ? summary(request) : (left.shift() ?? { text: "ok" }));
}

test("a compaction after a turn continues the last request and keeps the requests", async (t) => {
	const { mock, start } = await setup(t, {
		reply: replies([{ text: "First answer.", reasoning: "Thinking about it." }, { text: "Second answer." }]),
	});
	const pi = start({ thinking: "medium" });
	await pi.prompt("Port the parser to Rust.\nNever change files under generated/.");
	await pi.prompt("Start with the lexer.");
	await pi.send({ type: "compact", customInstructions: "the lexer tables" });
	const [summary] = summaries(mock);
	assertExtends(summary, ordinary(mock).at(-1));
	const last = textOf(summary.body.messages.at(-1));
	assert.match(last, /the lexer tables/);
	assert.match(last, /starting with the \w+ message that begins/);
	assert.doesNotMatch(last, /read again/, "nothing was shortened");
	assert.doesNotMatch(last, /\{\{/);
	assert.equal(textOf(summary.body.messages.at(-2)), "Second answer.");
	assert.match(notes(pi).join("\n"), /prompt tokens came from the cache/);

	const [entry] = compactions(await pi.sessionFile());
	assert.ok(entry.summary.startsWith("## Objective"));
	assert.match(entry.summary, /1\. Port the parser to Rust\.\nNever change files under generated\/\./);
	await pi.prompt("Go on.");
	const next = ordinary(mock).at(-1).body.messages;
	assert.ok(textOf(next[1]).includes(entry.summary));
	assert.equal(next[0].content, ordinary(mock)[0].body.messages[0].content);
	neverStock(mock);
});

test("between turns, unsent parallel tool results are shortened and the prefix is untouched", async (t) => {
	const { mock, start } = await setup(t, {
		window: 40_000,
		keep: 2_000,
		reply: replies([
			{ text: "Writing.", calls: [["write", { path: "a.txt", content: "a line of text\n".repeat(300) }], ["bash", { command: "echo short" }]] },
			{ calls: [["bash", { command: "head -c 48000 /dev/zero | tr '\\0' a" }], ["bash", { command: "head -c 48000 /dev/zero | tr '\\0' b" }]] },
			{ text: "Done." },
		]),
	});
	const pi = start();
	await pi.prompt("Write the file and read it.");
	const [summary] = summaries(mock);
	const at = mock.requests.indexOf(summary);
	assertExtends(summary, mock.requests[at - 1]);
	const tools = summary.body.messages.slice(mock.requests[at - 1].body.messages.length).filter((m) => m.role === "tool");
	assert.equal(tools.length, 2);
	for (const tool of tools) assert.ok(textOf(tool).length < 9_000 && /stays in the conversation/.test(textOf(tool)));
	assert.match(textOf(summary.body.messages.at(-1)), /never write that they were cut off, are incomplete or have to be read again/);
	const next = mock.requests[at + 1].body.messages.filter((m) => m.role === "tool");
	assert.equal(next.filter((m) => textOf(m).length > 40_000).length, 2, "the kept results reach the model whole");
	const [entry] = compactions(await pi.sessionFile());
	assert.match(entry.summary, /## Files modified\n\n- a\.txt/);
	neverStock(mock);
});

test("a cut inside a turn needs one request and keeps the turn's request", async (t) => {
	const calls = Array.from({ length: 6 }, (_, i) => ({ calls: [["bash", { command: `echo step ${i}; head -c 4000 /dev/zero | tr '\\0' z` }]] }));
	const { mock, start } = await setup(t, { keep: 2_500, reply: replies([...calls, { text: "All steps done." }]) });
	const pi = start();
	await pi.prompt("Run the six steps of the migration.");
	await pi.send({ type: "compact" });
	assert.equal(summaries(mock).length, 1);
	assertExtends(summaries(mock)[0], ordinary(mock).at(-1));
	const file = await pi.sessionFile();
	const [entry] = compactions(file);
	const kept = sessionEntries(file).find((e) => e.id === entry.firstKeptEntryId);
	assert.equal(kept.message.role, "assistant");
	assert.match(textOf(summaries(mock)[0].body.messages.at(-1)), /starting with the assistant message that calls bash/);
	assert.match(entry.summary, /1\. Run the six steps of the migration\./);
});

test("the summary logs in with what pi has for its model, never with an earlier request's headers", async (t) => {
	const { mock, models, root, start } = await setup(t, { before: [support("headers.ts")], reply: replies([]) });
	const token = join(root, "token");
	writeFileSync(token, "token-1");
	models.providers.test.headers = { "x-token": `!cat ${token}` };
	const pi = start();
	await pi.prompt("Go.");
	await pi.prompt("Go on.");
	writeFileSync(token, "token-2");
	await pi.send({ type: "compact" });
	const sent = mock.requests.map((r, i) => [r.summary, mock.headers[i]["x-token"], mock.headers[i].authorization]);
	assert.deepEqual(sent.slice(0, 2), Array(2).fill([false, "token-1", "Bearer gateway-login"]));
	assert.deepEqual(sent.slice(2), [[true, "token-2", "Bearer none"]]);
});

test("pi's timeout applies to the summary", async (t) => {
	const settings = { compaction: { keepRecentTokens: 1 }, retry: { enabled: false, provider: { timeoutMs: 400, maxRetries: 0 } } };
	const { mock, start } = await setup(t, { settings, reply: replies([], () => ({ text: summaryText(), wait: new Promise((resolve) => setTimeout(resolve, 3_000)) })) });
	const pi = start();
	await pi.prompt("Go.");
	const started = Date.now();
	await assert.rejects(pi.send({ type: "compact" }), /cancelled/i);
	assert.equal(summaries(mock).length, 4);
	assert.ok(Date.now() - started < 2_900, String(Date.now() - started));
});

test("with another API the limit stays above the budget for thinking", async (t) => {
	const { mock, start } = await setup(t, { reply: replies([]) });
	const pi = start({ thinking: "high" });
	await pi.prompt("Go.");
	await pi.prompt("Go on.");
	await pi.send({ type: "set_model", provider: "messages", modelId: "mock" });
	await assert.rejects(pi.send({ type: "compact" }), /cancelled/i, "the mock does not speak this format");
	const { max_tokens: limit, thinking, ninfer } = summaries(mock)[0].body;
	assert.ok(thinking.budget_tokens >= 1_024 && limit >= thinking.budget_tokens + 8_192, `${limit}, ${thinking.budget_tokens}`);
	assert.equal(ninfer, undefined);
});

test("repeated compaction keeps every request once, files and the last test results", async (t) => {
	const { mock, start } = await setup(t, {
		reply: replies([
			{ calls: [["write", { path: "src/a.py", content: "a = 1\n" }]] },
			{ calls: [["bash", { command: "python3 -m unittest nothing_here 2>&1" }]] },
			{ text: "The test fails." },
			{ text: "Noted." },
			{ calls: [["bash", { command: "make test || true; make build" }]] },
			{ text: "No makefile." },
		]),
	});
	const pi = start();
	const goal = "Goal of the whole chat: ship version 2 on 14 March with port 48213.";
	await pi.prompt(goal);
	await pi.send({ type: "compact" });
	await pi.prompt("continue");
	await pi.send({ type: "compact" });
	await pi.prompt("continue");
	await pi.send({ type: "compact" });
	const file = await pi.sessionFile();
	const all = compactions(file);
	assert.equal(all.length, 3);
	const text = all[2].summary;
	assert.equal(text.split(goal).length, 2);
	assert.match(text, /\n2\. continue\n3\. continue\n/);
	assert.match(text, /## Files modified\n\n- src\/a\.py/);
	assert.match(text, /whose last run failed\n\n- `python3 -m unittest nothing_here 2>&1` → exit 1/);
	assert.match(text, /make test \|\| true; make build/);
	for (const summary of summaries(mock).slice(1)) assertExtends(summary, mock.requests[mock.requests.indexOf(summary) - 1]);
	neverStock(mock);
});

test("after a restart the summary request still continues the last request", async (t) => {
	const list = [
		{ text: "One.", reasoning: "Some thought.", calls: [["bash", { command: "echo hi" }]] },
		{ text: "Two.", reasoning: "More thought." },
	];
	const { mock, start } = await setup(t, { reply: replies(list) });
	const first = start({ thinking: "high" });
	await first.prompt("Do the first thing.");
	const file = await first.sessionFile();
	await first.stop();
	const second = start({ session: file, thinking: "low" });
	await second.send({ type: "compact" });
	assertExtends(summaries(mock)[0], ordinary(mock).at(-1));
	assert.equal(summaries(mock)[0].body.reasoning_effort, "high");
	assert.equal(compactions(file).length, 1);
});

for (const restart of [false, true]) {
	test(`changes made by other extensions are repeated${restart ? " after a restart" : ""}`, async (t) => {
		const { mock, start } = await setup(t, {
			before: [support("rewriter.ts")],
			reply: replies([{ text: "One." }, { text: "Two." }, { text: "Three." }]),
		});
		let pi = start();
		await pi.prompt("First REMOVE-ME.");
		await pi.prompt("Second SECRET word.");
		await pi.prompt("Third.");
		const last = ordinary(mock).at(-1);
		assert.ok(!last.prompt.includes("SECRET") && !last.prompt.includes("REMOVE-ME"), "the test extension works");
		assert.equal(last.body.extra_field, 7);
		if (restart) {
			const session = await pi.sessionFile();
			await pi.stop();
			pi = start({ session });
		}
		await pi.send({ type: "compact" });
		assertExtends(summaries(mock)[0], last);
	});
}

test("requests of extensions are not listed as the user's", async (t) => {
	const { mock, start } = await setup(t, { before: [support("sender.ts")], reply: replies([]) });
	const pi = start();
	await pi.prompt("The user's request.");
	const from = pi.events.length;
	await pi.send({ type: "prompt", message: "/send-as-extension" });
	await pi.waitFor((e) => e.type === "agent_settled", { from });
	await pi.prompt("The newest request.");
	await pi.prompt("Kept.");
	await pi.send({ type: "compact" });
	const [entry] = compactions(await pi.sessionFile());
	assert.ok(summaries(mock)[0].prompt.includes("Sent by an extension"));
	assert.doesNotMatch(entry.summary, /Sent by an extension/);
	assert.match(entry.summary, /1\. The user's request\.\n2\. The newest request\./);
});

test("a tool call or a wrong reply is corrected within the cached turn", async (t) => {
	const wrong = [
		{ text: "Let me look.", calls: [["bash", { command: "touch EXECUTED" }], ["bash", { command: "touch EXECUTED" }]] },
		{ text: "The work goes well." },
		{ text: summaryText() },
	];
	const { mock, start, work } = await setup(t, { reply: replies([], () => wrong.shift()) });
	const pi = start();
	await pi.prompt("Go.");
	await pi.send({ type: "compact" });
	const [first, second, third] = summaries(mock);
	assertExtends(first, ordinary(mock).at(-1));
	assertExtends(second, first);
	assertExtends(third, second);
	assert.equal(second.body.messages.filter((m) => m.role === "tool").length, 2);
	assert.match(textOf(third.body.messages.at(-1)), /none of the template's headings/);
	const { existsSync } = await import("node:fs");
	assert.ok(!existsSync(`${work}/EXECUTED`));
	assert.equal(compactions(await pi.sessionFile()).length, 1);
});

test("missing sections are asked for once, and the form never cancels a compaction", async (t) => {
	let list;
	const reply = replies([], () => list.shift() ?? { status: 400, error: "one request too many" });
	const { mock, start } = await setup(t, { reply });
	const pi = start();
	const free = (name) => `${name}: the user wants the parser in Rust with the same output. `.repeat(5).trim();
	const call = (text) => ({ text, calls: [["bash", { command: "touch EXECUTED" }]] });
	const bad = { status: 400, error: "bad request" };
	const partial = "## Objective\n- Port the parser\n\n## Important Details\n- Keep the output\n\n## Next Move\n1. Test the lexer\n\n## Relevant Files\n- (none)";
	const work = "## Work State\n### Active\n- The lexer is half done";
	const whole = partial.replace("\n\n## Next Move", `\n\n${work}\n\n## Next Move`);
	const lacking = /asked again \(missing: Work State\)/;
	const cases = [
		["the missing section comes", [{ text: partial }, { text: `Here it is:\n${work}` }], whole, lacking],
		["it still does not come", [{ text: partial }, { text: "There is nothing more to say." }], partial, lacking],
		["the follow-up fails", [{ text: partial }, bad], partial, lacking],
		["the follow-up is cut off", [{ text: partial }, { text: work, finish: "length" }], partial, lacking],
		["the follow-up is a tool call", [{ text: partial }, call(work)], partial, lacking],
		["no heading twice: the second text", [{ text: free("one") }, { text: free("two") }], free("two"), /asked again \(no headings\)/],
		["an ordinary answer, then a summary", [{ text: "OK, I will go on." }, { text: whole }], whole, /asked again \(no summary\)/],
		["text, a tool call and nothing", [{ text: free("one") }, call(""), { text: "" }], free("one"), /\(no headings; tool call\)/],
		["nothing to ask", [{ text: whole }], whole, /came from the cache\. Read/],
	];
	for (const [name, answers, expected, note] of cases) {
		list = [...answers];
		const from = summaries(mock).length;
		await pi.prompt(`Go on with: ${name}.`);
		await pi.send({ type: "compact" });
		assert.equal(list.length, 0, name);
		assert.equal(summaries(mock).length - from, answers.length, name);
		const entry = compactions(await pi.sessionFile()).at(-1);
		assert.ok(entry.summary.startsWith(`${expected}\n\n${REQUESTS}`), `${name}: ${entry.summary.slice(0, 300)}`);
		assert.ok(entry.summary.includes("1. Go on with: the missing section comes"), name);
		assert.match(notes(pi).at(-1), note, name);
	}
	const [first, second] = summaries(mock);
	assertExtends(second, first);
	assert.match(textOf(second.body.messages.at(-1)), /leaves out a section[^]*## Work State\n### Completed\n- \[/);
	assert.doesNotMatch(textOf(second.body.messages.at(-1)), /## Next Move/);
	// Text beside a tool call is no summary, whatever it looks like. A text without headings may be an
	// ordinary answer: it does not replace the history just because the server failed after it.
	for (const answers of [
		[{ text: free("one") }, bad, bad],
		[{ text: free("one") }, { text: whole, finish: "length" }, { text: whole, finish: "length" }],
		[call(whole), call(partial), call("")],
		[{ text: "" }, { text: "OK." }, { text: "Done." }],
	]) {
		list = [...answers];
		await pi.prompt("Once more.");
		await assert.rejects(pi.send({ type: "compact" }), /cancelled/i);
		assert.equal(list.length, 0);
	}
	assert.equal(compactions(await pi.sessionFile()).length, cases.length);
	neverStock(mock);
});

test("a wrong reply is corrected in a nearly full context too", async (t) => {
	const list = [{ calls: [["bash", { command: "echo no" }]] }, { text: "The work goes well." }, { text: summaryText("Written at last") }];
	const { mock, start } = await setup(t, { window: 60_000, keep: 5_000, reply: replies([], () => list.shift()) });
	const pi = start();
	for (let i = 0; i < 6; i++) await pi.prompt(`Message ${i}: ${"word ".repeat(5_400)}`);
	assert.equal(summaries(mock).length, 0);
	await pi.send({ type: "compact" });
	assert.equal(summaries(mock).length, 3);
	assert.match(compactions(await pi.sessionFile())[0].summary, /Written at last/);
});

test("a reply cut off at its limit is asked for once more with a larger one", async (t) => {
	const list = [{ text: summaryText(), finish: "length" }, { text: summaryText("The whole summary") }];
	const { mock, start } = await setup(t, { maxTokens: 60_000, reply: replies([], () => list.shift()) });
	const pi = start();
	await pi.prompt("Go.");
	await pi.send({ type: "compact" });
	const [first, second] = summaries(mock);
	assert.equal(second.body.max_tokens, 2 * first.body.max_tokens);
	assert.deepEqual(second.body.messages.slice(0, -1), first.body.messages.slice(0, -1));
	assert.match(compactions(await pi.sessionFile())[0].summary, /The whole summary/);
});

test("reasoning that uses up the limit gets a larger one, also in a full context", async (t) => {
	const thought = { reasoning: "Let me think. ".repeat(50), finish: "length" };
	const list = [thought, { text: summaryText("Written after thinking") }];
	// The model's own limit is no more than the first one, as with pi's default.
	const { mock, start } = await setup(t, { window: 60_000, keep: 20_000, reply: replies([], () => list.shift()) });
	const pi = start({ thinking: "high" });
	for (let i = 0; i < 6; i++) await pi.prompt(`Message ${i}: ${"word ".repeat(5_600)}`);
	assert.equal(summaries(mock).length, 0);
	await pi.send({ type: "compact" });
	const [first, second] = summaries(mock);
	assert.ok(second.body.max_tokens >= 1.25 * first.body.max_tokens, `${first.body.max_tokens}, ${second.body.max_tokens}`);
	assert.ok(second.total + second.body.max_tokens <= 60_000);
	assert.equal(second.body.reasoning_effort, first.body.reasoning_effort);
	const shared = second.body.messages.slice(0, -1);
	assert.deepEqual(shared, ordinary(mock).at(-1).body.messages.slice(0, shared.length));
	assert.match(compactions(await pi.sessionFile())[0].summary, /Written after thinking/);
});

test("a second cut-off reply cancels the compaction", async (t) => {
	const { mock, start } = await setup(t, { reply: replies([], () => ({ text: summaryText(), finish: "length" })) });
	const pi = start();
	await pi.prompt("Go.");
	await assert.rejects(pi.send({ type: "compact" }), /cancelled/i);
	assert.deepEqual(summaries(mock).map((r) => r.body.max_tokens), [16_384, 32_768]);
	assert.match(notes(pi).at(-1), /cut off at 16384 and again at 32768 tokens/);
	neverStock(mock);
});

test("an error after the summary is written cancels the compaction", async (t) => {
	const { mock, start } = await setup(t, { before: [support("broken.ts")], reply: replies([]) });
	const pi = start();
	await pi.prompt("Go.");
	const file = await pi.sessionFile();
	const before = sessionEntries(file);
	await assert.rejects(pi.send({ type: "compact" }), /cancelled/i);
	assert.equal(summaries(mock).length, 1);
	assert.match(notes(pi).at(-1), /Compaction failed: unreadable entry\. The conversation is unchanged/);
	assert.deepEqual(sessionEntries(file), before);
	neverStock(mock);
});

test("a goal in the second message and one in the middle survive five compactions over the budget", async (t) => {
	const { mock, start } = await setup(t, { window: 60_000, reply: replies([]) });
	const pi = start();
	const early = "By the way:\nthe real goal of this chat is to retire the old billing server before 9 May.";
	const middle = "One more thing.\nWhatever happens, the export format must stay version 7.";
	const paste = (n) => `Look at log ${n}.\n${`line ${n} `.repeat(2_000)}\nWhat went wrong in ${n}?`;
	const chat = ["Hello, have a look around.", early, paste(1), paste(2), "continue", middle, paste(3), "continue", paste(4), "continue"];
	for (let round = 0; round < 5; round++) {
		await pi.prompt(chat[2 * round]);
		await pi.prompt(chat[2 * round + 1]);
		await pi.send({ type: "compact" });
	}
	const all = compactions(await pi.sessionFile());
	assert.equal(all.length, 5);
	const { summary } = all[4];
	const list = summary.slice(summary.indexOf(REQUESTS));
	assert.ok(list.includes(`2. ${early}\n`) && list.includes(`6. ${middle}\n`));
	for (const n of [1, 2, 3, 4]) assert.ok(list.includes(`Look at log ${n}.`) && list.includes(`What went wrong in ${n}?`));
	assert.ok(list.length < 60_000 * 0.35 + 1_500 && list.length > 60_000 * 0.3, String(list.length));
	assert.ok(textOf(summaries(mock).at(-1).body.messages[1]).includes(early));
});

test("the cached conversation is left alone, and a server that refuses the field is asked once without it", async (t) => {
	let refuse = true;
	const summary = (r) => (refuse && r.body.ninfer ? { status: 400, error: "Unrecognized request argument supplied: ninfer" } : { text: summaryText() });
	const { mock, start } = await setup(t, { reply: replies([], summary) });
	const pi = start();
	await pi.prompt("Go.");
	await pi.send({ type: "compact" });
	assert.deepEqual(summaries(mock).map((r) => r.body.ninfer), [{ cache_write: false }, undefined]);
	assertExtends(summaries(mock)[1], ordinary(mock).at(-1));
	refuse = false;
	await pi.prompt("Go on.");
	await pi.send({ type: "compact" });
	assert.deepEqual(summaries(mock).slice(2).map((r) => r.body.ninfer), [{ cache_write: false }]);
	assert.ok(ordinary(mock).every((r) => !("ninfer" in r.body)));
	mock.reply = (r) => (r.summary ? { status: 400, error: "bad request" } : { text: "ok" });
	await pi.prompt("And on.");
	await assert.rejects(pi.send({ type: "compact" }), /cancelled/i);
	assert.equal(summaries(mock).length, 5, "a lasting refusal is repeated once");
});

test("the cached conversation is left alone after passing failures too", async (t) => {
	const cases = [
		[[503, 503, 503, 503], [1, 1, 1, 1]],
		[[429, 429, 429, 429], [1, 1, 0, 0]],
		[[503, 429, 503, 503], [1, 1, 1, 0]],
	];
	for (const [codes, fields] of cases) {
		const left = [...codes];
		const { mock, start } = await setup(t, { reply: replies([], () => ({ status: left.shift(), error: "busy" })) });
		const pi = start();
		await pi.prompt("Go.");
		await assert.rejects(pi.send({ type: "compact" }), /cancelled/i);
		assert.deepEqual(summaries(mock).map((r) => Number("ninfer" in r.body)), fields, String(codes));
	}
	const list = [{ text: "## Obj", drop: true }, { text: summaryText() }];
	const { mock, start } = await setup(t, { reply: replies([], () => list.shift()) });
	const pi = start();
	await pi.prompt("Go.");
	await pi.send({ type: "compact" });
	assert.deepEqual(summaries(mock).map((r) => "ninfer" in r.body), [true, true]);
});

test("passing failures are tried again", async (t) => {
	const list = [{ status: 503 }, { text: "## Objective\n- cut", drop: true }, { text: summaryText() }];
	const { mock, start } = await setup(t, { reply: replies([], () => list.shift()) });
	const pi = start();
	await pi.prompt("Go.");
	await pi.send({ type: "compact" });
	assert.equal(summaries(mock).length, 3);
	assert.equal(compactions(await pi.sessionFile()).length, 1);
});

test("a compaction that keeps failing leaves the conversation as it is", async (t) => {
	const { mock, start } = await setup(t, { reply: replies([], () => ({ status: 503 })) });
	const pi = start();
	await pi.prompt("Go.");
	const file = await pi.sessionFile();
	const before = sessionEntries(file);
	await assert.rejects(pi.send({ type: "compact" }), /cancelled/i);
	assert.equal(summaries(mock).length, 4);
	assert.deepEqual(sessionEntries(file), before);
	assert.match(notes(pi).at(-1), /Compaction failed: .*The conversation is unchanged/);
	await pi.prompt("Still there?");
	const last = ordinary(mock).at(-1);
	assert.deepEqual(last.body.messages.slice(0, 2), ordinary(mock)[0].body.messages);
	neverStock(mock);
});

test("a context the server refuses is compacted and the turn goes on", async (t) => {
	const { mock, start } = await setup(t, {
		window: 30_000,
		// Pi thinks there is room, so only the server's refusal starts the compaction.
		settings: { compaction: { reserveTokens: 100, keepRecentTokens: 1_000 } },
		reply: replies([{ text: `Hello. ${"word ".repeat(3_000)}` }, { calls: [["bash", { command: "head -c 30000 /dev/zero | tr '\\0' z" }]] }, { text: "Finished." }]),
	});
	mock.window = 10_000;
	const pi = start();
	await pi.prompt("Hello, we will look at logs.");
	await pi.prompt("Print the log.");
	const file = await pi.sessionFile();
	assert.equal(compactions(file).length, 1);
	const summary = summaries(mock).at(-1);
	assert.ok(summary.total <= mock.window);
	const sent = ordinary(mock)[1].body.messages;
	const shared = summary.body.messages.slice(0, -1).slice(0, sent.length);
	assert.deepEqual(shared, sent.slice(0, shared.length));
	assert.ok(textOf(ordinary(mock).at(-1).body.messages.at(-1)).length >= 30_000, "the result reaches the model whole");
	assert.equal(sessionEntries(file).findLast((e) => e.type === "message").message.content[0].text, "Finished.");
	neverStock(mock);
});

test("a failed automatic compaction neither stops the run nor is repeated at every turn", async (t) => {
	const step = { calls: [["bash", { command: "echo more" }]] };
	const { mock, start } = await setup(t, {
		window: 40_000,
		reply: replies(
			[{ calls: [["bash", { command: "head -c 50000 /dev/zero | tr '\\0' a" }]] }, { calls: [["bash", { command: "head -c 50000 /dev/zero | tr '\\0' a" }]] }, step, step, step, { text: "Done." }],
			() => ({ status: 400, error: "bad request" }),
		),
	});
	const pi = start();
	await pi.prompt("Work.");
	assert.deepEqual(summaries(mock).map((r) => "ninfer" in r.body), [true, false]);
	const file = await pi.sessionFile();
	assert.equal(compactions(file).length, 0);
	assert.equal(sessionEntries(file).findLast((e) => e.type === "message").message.content[0].text, "Done.");
	mock.reply = () => ({ text: summaryText() });
	await pi.send({ type: "compact" });
	assert.equal(compactions(file).length, 1);
	neverStock(mock);
});

test("a full context is cut back only inside the messages that stay", async (t) => {
	const { mock, start } = await setup(t, { keep: 12_000, reply: replies([]) });
	const pi = start();
	for (let i = 0; i < 6; i++) await pi.prompt(`Message ${i}: ${"word ".repeat(2_000)}`);
	mock.window = ordinary(mock).at(-1).total;
	// A gateway may pass on the server's text without the code that pi knows.
	mock.tooLong = (total) => `prepared prompt has ${total} tokens, exceeding Engine max_context ${mock.window}`;
	await pi.send({ type: "compact" });
	assert.ok(summaries(mock).length > 1, "the server refused the first try");
	const accepted = summaries(mock).at(-1).body.messages;
	const last = ordinary(mock).at(-1).body.messages;
	const shared = accepted.slice(0, -1);
	assert.ok(shared.length < last.length);
	assert.deepEqual(shared, last.slice(0, shared.length));
	const file = await pi.sessionFile();
	const [entry] = compactions(file);
	const users = sessionEntries(file).filter((e) => e.type === "message" && e.message.role === "user");
	const removed = users.slice(0, users.findIndex((e) => e.id >= entry.firstKeptEntryId));
	assert.ok(removed.every((e) => accepted.some((m) => textOf(m) === textOf(e.message))));
});

test("a prompt that is refused again and again is given up, also with an unknown or wrong window", async (t) => {
	for (const window of [0, 1_000_000]) {
		const { mock, start } = await setup(t, { window: window || 100_000, keep: 12_000, before: [support("windowless.ts")], reply: replies([]) });
		const env = { MOCK_URL: mock.url };
		// Without a window pi compacts after every turn.
		const settings = { compaction: { enabled: false, keepRecentTokens: 12_000 }, retry: { enabled: false } };
		const pi = start({ model: window ? "test/mock" : "windowless/mock", env, settings });
		for (let i = 0; i < 6; i++) await pi.prompt(`Message ${i}: ${"word ".repeat(2_000)}`);
		const whole = ordinary(mock).at(-1).total;
		mock.window = whole - 1_000;
		await pi.send({ type: "compact" });
		assert.ok(summaries(mock).length <= 4, `${window}: ${summaries(mock).length}`);
		assert.equal(compactions(await pi.sessionFile()).length, 1);
		for (let i = 0; i < 3; i++) await pi.prompt(`More ${i}: ${"word ".repeat(10_000)}`);
		const before = summaries(mock).length;
		mock.window = 1;
		await assert.rejects(pi.send({ type: "compact" }), /cancelled/i);
		assert.ok(summaries(mock).length - before <= 6, `${window}: ${summaries(mock).length - before}`);
	}
});

test("an interrupted reply is replaced by a note, and an interrupted compaction changes nothing", async (t) => {
	let hang = false;
	const { mock, start } = await setup(t, {
		reply: (request) => {
			if (request.summary) return hang ? { text: "## Obj", hang } : { text: summaryText() };
			return textOf(request.body.messages.at(-1)).includes("Stop me") ? { text: "I was", hang: true } : { text: "ok" };
		},
	});
	const pi = start();
	await pi.prompt("Go.");
	const from = pi.events.length;
	await pi.send({ type: "prompt", message: "Stop me." });
	while (ordinary(mock).length < 2) await new Promise((resolve) => setTimeout(resolve, 20));
	await new Promise((resolve) => setTimeout(resolve, 200));
	await pi.send({ type: "abort" });
	await pi.waitFor((e) => e.type === "agent_settled", { from });
	const file = await pi.sessionFile();
	hang = true;
	const compacting = assert.rejects(pi.send({ type: "compact" }));
	while (summaries(mock).length < 1) await new Promise((resolve) => setTimeout(resolve, 20));
	await pi.send({ type: "abort" });
	await compacting;
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.equal(summaries(mock).length, 1, "no request follows an abort");
	assert.equal(compactions(file).length, 0);
	hang = false;
	await pi.send({ type: "compact" });
	const summary = summaries(mock).at(-1);
	assertExtends(summary, ordinary(mock).at(-1));
	assert.equal(textOf(summary.body.messages.at(-2)), "(The reply was interrupted.)");
	assert.equal(compactions(file).length, 1);
});

test("only the active branch is summarized, and another model gets the whole conversation", async (t) => {
	const { mock, start } = await setup(t, { before: [support("sender.ts")], reply: replies([]) });
	const pi = start();
	await pi.prompt("Shared start.");
	await pi.prompt("Abandoned idea.");
	await pi.send({ type: "prompt", message: "/back-to-start" });
	await pi.prompt("Better idea.");
	await pi.send({ type: "set_model", provider: "test", modelId: "other" });
	await pi.send({ type: "compact" });
	const [summary] = summaries(mock);
	assert.equal(summary.body.model, "other");
	assert.ok(summary.prompt.includes("Shared start.") && summary.prompt.includes("Better idea."));
	assert.ok(!summary.prompt.includes("Abandoned idea."));
	assert.doesNotMatch(compactions(await pi.sessionFile())[0].summary, /Abandoned/);
});

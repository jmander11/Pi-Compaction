import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionEntries } from "../eval/pi-rpc.mjs";
import { summaryText, textOf } from "./support/mock.mjs";
import { setup } from "./support/setup.mjs";

const WINDOW = 409_600;
const REPLY = 4_096;
/** Pi compacts above WINDOW - 16,384. A long reply can still end beyond that. */
const SIZES = [385_000, 389_000, 391_000, 391_500, 392_000, 392_500, 393_000, 393_216, 394_000, 396_000, 398_000, 400_000, 401_000, 402_000, 404_000, 406_000, 408_000, 409_600];
/** Characters of the unanswered results. */
const RESULTS = [[20], [49_000], [49_000, 49_000, 49_000]];

test("only messages that stay are ever left out", async (t) => {
	let next = [];
	const { mock, start } = await setup(t, {
		window: WINDOW,
		keep: 1,
		settings: { compaction: { enabled: false, keepRecentTokens: 1 }, retry: { enabled: false } },
		reply: (request) => (request.summary ? { text: summaryText() } : (next.shift() ?? { text: "ok" })),
	});
	const pi = start();
	// Only the last question and its reply stay. Before them is too much for a summary, two messages earlier would do.
	next = [{ text: "one", tokens: 300_000 }, { text: "two", tokens: 408_300 }, { text: "three", tokens: 409_000 }];
	for (const message of ["First.", "Second.", "Third."]) await pi.prompt(message);
	await assert.rejects(pi.send({ type: "compact" }), /cancelled/i);
	assert.equal(mock.requests.filter((request) => request.summary).length, 0, "the summary would not cover what is thrown away");
	const notes = pi.events.filter((e) => e.method === "notify").map((e) => e.message);
	assert.match(notes.at(-1), /no room left for a summary/);
	// With a smaller second reply, leaving out what stays is enough.
	await pi.send({ type: "new_session" });
	next = [{ text: "one", tokens: 300_000 }, { text: "two", tokens: 390_000 }, { text: "three", tokens: 409_000 }];
	for (const message of ["First.", "Second.", "Third."]) await pi.prompt(message);
	await pi.send({ type: "compact" });
	const [summary] = mock.requests.filter((request) => request.summary);
	const sent = summary.body.messages.map(textOf);
	assert.ok(sent.includes("two") && !sent.includes("three"));
	const [entry] = sessionEntries(await pi.sessionFile()).filter((e) => e.type === "compaction");
	const kept = sessionEntries(await pi.sessionFile()).find((e) => e.id === entry.firstKeptEntryId);
	assert.notEqual(textOf(kept.message), "two");
});

test("after an aborted automatic compaction the next one continues the last request too", async (t) => {
	let next = [];
	let hang = true;
	const { mock, start } = await setup(t, {
		window: WINDOW,
		keep: 13_000,
		reply: (request) => (request.summary ? { text: hang ? "## Obj" : summaryText(), hang } : (next.shift() ?? { text: "ok" })),
	});
	const pi = start();
	await pi.prompt("Hello.");
	await pi.prompt(`Begin. ${"word ".repeat(2_500)}`);
	next = [{ calls: [["bash", { command: "head -c 49000 /dev/zero | tr '\\0' a" }]], tokens: 388_300 }];
	const turn = pi.prompt("Go on.");
	const summaries = () => mock.requests.filter((request) => request.summary);
	while (summaries().length < 1) await new Promise((resolve) => setTimeout(resolve, 20));
	await pi.send({ type: "abort" });
	await turn;
	hang = false;
	const before = mock.requests.findLast((request) => !request.summary).body.messages;
	await pi.prompt("What did it say?");
	const sent = summaries()[1].body.messages;
	assert.deepEqual(sent.slice(0, before.length), before);
	assert.ok(sent.some((message) => message.role === "tool" && textOf(message).includes("only this copy lacks its middle")));
	assert.doesNotMatch(textOf(sent.at(-1)), /are not shown to you/);
	assert.ok(JSON.stringify(mock.requests.at(-1).body.messages).includes("a".repeat(48_000)), "the result reaches the model whole");
});

test("results before a reply that ended early are repeated whole, and shortened only to make room", async (t) => {
	const early = {
		text: { text: "It says", hang: true },
		"lost connection": { text: "It says", drop: true },
		thinking: { reasoning: "It is long.", hang: true },
		"open call": { openCall: true, hang: true },
	};
	for (const [name, answer] of Object.entries(early)) {
		for (const [size, whole] of [[300_000, true], [394_000, false]]) {
			const label = `${name}, ${size}`;
			let next = [];
			const { mock, start } = await setup(t, {
				window: WINDOW,
				keep: 13_000,
				settings: { compaction: { enabled: false, keepRecentTokens: 13_000 }, retry: { enabled: false, provider: { maxRetries: 0 } } },
				reply: (request) => (request.summary ? { text: summaryText() } : (next.shift() ?? { text: "ok" })),
			});
			const pi = start({ thinking: "high" });
			await pi.prompt("Hello.");
			await pi.prompt(`Begin. ${"word ".repeat(2_500)}`);
			next = [{ calls: [["bash", { command: "head -c 49000 /dev/zero | tr '\\0' a" }]], tokens: size }, answer];
			const turn = pi.prompt("Go on.");
			if (answer.hang) {
				while (mock.requests.length < 4) await new Promise((resolve) => setTimeout(resolve, 20));
				await new Promise((resolve) => setTimeout(resolve, 200));
				await pi.send({ type: "abort" });
			}
			await turn;
			const last = mock.requests.at(-1).body.messages;
			assert.equal(textOf(last.at(-1)).length, 49_000, label);
			await pi.send({ type: "compact" });
			const summary = mock.requests.at(-1).body.messages;
			assert.doesNotMatch(JSON.stringify(summary), /It says|It is long|\{\\+"pa/, `${label}: pi never sends such a reply`);
			assert.equal(mock.requests.filter((request) => request.summary).length, 1, label);
			assert.equal(textOf(summary.at(-2)), "(The reply was interrupted.)", label);
			assert.doesNotMatch(textOf(summary.at(-1)), /are not shown to you/, label);
			const same = whole ? last : last.slice(0, -1);
			assert.deepEqual(summary.slice(0, same.length), same, label);
			if (!whole) assert.match(textOf(summary[same.length]), /only this copy lacks its middle/, label);
			await pi.prompt("What did it say?");
			assert.ok(JSON.stringify(mock.requests.at(-1).body.messages).includes("a".repeat(48_000)), `${label}: the result stays whole`);
			await pi.stop();
		}
	}
});

test("missing sections are not asked for when that would leave messages out", async (t) => {
	const partial = "## Objective\n- Port the parser\n\n## Next Move\n1. Test the lexer";
	const call = [["bash", { command: "echo short" }]];
	let next;
	const { mock, start } = await setup(t, {
		window: WINDOW,
		keep: 2_000,
		reply: (request) => (request.summary ? { text: partial, reasoning: "I think. ".repeat(3_000) } : (next.shift() ?? { text: "ok" })),
	});
	const pi = start({ thinking: "high" });
	next = [];
	await pi.prompt("Hello.");
	for (const [size, requests] of [[393_300, 2], [398_000, 1]]) {
		const from = mock.requests.length;
		next = [{ text: "ok" }, { calls: call, tokens: size }];
		await pi.prompt(`Begin. ${"word ".repeat(2_500)}`);
		await pi.prompt("Go on.");
		const summaries = mock.requests.slice(from).filter((request) => request.summary);
		assert.equal(summaries.length, requests, String(size));
		for (const { body } of summaries) assert.doesNotMatch(JSON.stringify(body.messages), /are not shown to you/, String(size));
		const [entry] = sessionEntries(await pi.sessionFile()).filter((e) => e.type === "compaction").slice(-1);
		assert.ok(entry.summary.startsWith(partial), String(size));
	}
});

for (const thinking of ["off", "high"]) {
	test(`near the end of the window the summary request leaves out as little as possible (thinking ${thinking})`, async (t) => {
		let next;
		const { mock, start } = await setup(t, {
			window: WINDOW,
			keep: 2_000,
			maxTokens: 32_768,
			reply: (request) => (request.summary ? { text: summaryText() } : (next.shift() ?? { text: "ok" })),
		});
		const pi = start({ thinking });
		next = [];
		let whole = 0;
		for (const size of SIZES) {
			for (const results of RESULTS) {
				const name = `${size} tokens, results of ${results}`;
				const from = mock.requests.length;
				const calls = results.map((chars) => ["bash", { command: `head -c ${chars} /dev/zero | tr '\\0' a` }]);
				next = [{ text: "ok" }, { text: "I look.", reasoning: "Hm.", calls, tokens: size }];
				await pi.prompt(`Begin. ${"word ".repeat(2_500)}`);
				await pi.prompt("Go on.");
				let summary = mock.requests.slice(from).find((r) => r.summary);
				// Below the threshold pi does not compact by itself in the middle of the turn.
				if (!summary) continue;
				const before = mock.requests[mock.requests.indexOf(summary) - 1].body.messages;
				const sent = summary.body.messages;
				assert.deepEqual(sent.slice(0, before.length), before, name);
				const added = sent.slice(before.length);
				const instruction = textOf(sent.at(-1));
				const tokens = added.slice(1).reduce((sum, message) => sum + textOf(message).length / 3.5, 0);
				if (added.length === 1) {
					// Everything after the last request is left out, no more and no less, and named.
					assert.ok(size + 1_200 + instruction.length / 3.5 + REPLY > WINDOW - 2_500, `${name}: left out although there was room`);
					assert.match(instruction, /are not shown to you[^]*bash "/, name);
				} else {
					whole += 1;
					assert.equal(added.length, 2 + results.length, name);
					assert.ok(size + tokens + summary.body.max_tokens <= WINDOW, `${name}: ${tokens} + ${summary.body.max_tokens}`);
					assert.doesNotMatch(instruction, /are not shown to you/, name);
				}
				// What is only estimated may turn out a fifth larger.
				if (added.length > 1) assert.ok(size + 1.2 * (tokens + 1) + summary.body.max_tokens <= WINDOW, `${name}: no margin`);
				assert.ok(summary.body.max_tokens >= REPLY, `${name}: ${summary.body.max_tokens}`);
				if (size <= 400_000) assert.ok(added.length > 1, `${name}: messages were left out`);
				if (size <= WINDOW - 16_384) assert.ok(summary.body.max_tokens >= 8_192, name);
			}
		}
		assert.ok(whole >= 25, String(whole));
	});
}

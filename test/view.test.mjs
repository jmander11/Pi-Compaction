import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { sessionEntries } from "../eval/pi-rpc.mjs";
import { summaryText } from "./support/mock.mjs";
import { EXTENSION, setup } from "./support/setup.mjs";
import { Tui } from "./support/tui.mjs";

const ESC = "\x1b";
const PAGE_DOWN = "\x1b[6~";
const LEFT = "\x1b[D";
const noTerminal = spawnSync("script", ["--version"]).status === 0 ? false : "needs util-linux's script";

/** A session with two summaries and then a turn of two tool calls and an answer; `during` acts while the model is writing. */
async function run(t, during) {
	let writing;
	const started = new Promise((resolve) => {
		writing = resolve;
	});
	let finish;
	const wait = new Promise((resolve) => {
		finish = resolve;
	});
	let summaries = 0;
	let step = 0;
	const { mock, root, models, start } = await setup(t, {
		reply: (request) => {
			if (request.summary) {
				summaries += 1;
				return { text: summaryText(`Objective number ${summaries}`, `\n${"- a detail of the work\n".repeat(60)}- the LAST detail`) };
			}
			if (!JSON.stringify(request.body.messages.at(-1)).includes("Work on.") && step === 0) return { text: "ok" };
			step += 1;
			if (step === 1) {
				writing();
				return { text: "First I look.", calls: [["bash", { command: "echo one" }]], wait };
			}
			return step === 2 ? { calls: [["bash", { command: "echo two" }]] } : { text: "ALL FINISHED." };
		},
	});
	const first = start();
	await first.prompt("Begin.");
	await first.send({ type: "compact" });
	await first.prompt("Continue.");
	await first.send({ type: "compact" });
	const session = await first.sessionFile();
	await first.stop();
	const from = mock.requests.length;
	const tui = new Tui({ root, models, session, model: "test/mock", settings: { compaction: { keepRecentTokens: 1 } }, extensions: [EXTENSION] });
	t.after(() => tui.stop());
	await tui.see(/mock/);
	await tui.type("Work on.");
	await tui.type("\r");
	await started;
	await during(tui, finish);
	finish();
	await tui.see(/ALL FINISHED\./);
	await new Promise((resolve) => setTimeout(resolve, 300));
	const entries = sessionEntries(session);
	const plain = (value) => JSON.parse(JSON.stringify(value).replaceAll(root, "/root").replace(/call_\d+_/g, "call_"));
	return {
		requests: mock.requests.slice(from).map((r) => plain(r.body)),
		messages: entries.filter((e) => e.type === "message").map(({ message }) => plain([message.role, message.content])),
		types: entries.map((entry) => entry.type),
		files: readdirSync(join(root, "sessions")).length,
	};
}

test("the summaries can be read while the model works, and the turn does not notice", { skip: noTerminal }, async (t) => {
	const closed = await run(t, async () => {});
	const opened = await run(t, async (tui, finish) => {
		let from = await tui.type("/summary");
		await tui.type("\r");
		await tui.see(/Summary 2 of 2/, from);
		await tui.see(/Objective number 2/, from);
		assert.doesNotMatch(tui.text(from), /the LAST detail/);
		for (let i = 0; i < 3; i++) from = await tui.type(PAGE_DOWN);
		await tui.see(/the LAST detail/);
		from = await tui.type(LEFT);
		await tui.see(/Summary 1 of 2/, from);
		await tui.see(/Objective number 1/, from);
		await tui.type(ESC);
		from = await tui.type(`${ESC}s`);
		await tui.see(/Summary 2 of 2/, from);
		// The model goes on and ends its turn while the window is open.
		finish();
		for (let i = 0; i < 40; i++) await new Promise((resolve) => setTimeout(resolve, 50));
		from = await tui.type(ESC);
		await tui.see(/ALL FINISHED\./, from);
	});
	assert.equal(closed.requests.length, 3);
	assert.deepEqual(opened, closed);
});

test("the message after a compaction says how to read the summary; without a terminal the command only answers", async (t) => {
	const { start } = await setup(t, { reply: (request) => ({ text: request.summary ? summaryText() : "ok" }) });
	const pi = start();
	const notes = () => pi.events.filter((e) => e.method === "notify").map((e) => e.message);
	await pi.prompt("Go.");
	await pi.send({ type: "compact" });
	assert.match(notes().at(-1), /Read the summary with \/summary or alt\+s\.$/);
	const before = sessionEntries(await pi.sessionFile());
	await pi.send({ type: "prompt", message: "/summary" });
	assert.match(notes().at(-1), /needs pi's interactive mode/);
	assert.deepEqual(sessionEntries(await pi.sessionFile()), before);
});

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { piPackage } from "../eval/pi-rpc.mjs";
import { boundRequests, collectFacts, commandKey, DETAILS_KEY, ORIGIN_ENTRY, parseFacts, textHash } from "../src/facts.ts";
import { renderRequests, renderSummary } from "../src/render.ts";
import { markUnverified, parseSummary, renderFollowUp, renderPrompt, withSections } from "../src/summary.ts";
import { apply, diff, isEmpty } from "../src/wire.ts";
import { summaryText, textOf } from "./support/mock.mjs";

// Within pi its packages are found by themselves; here they are those of the pi under test.
const parentURL = pathToFileURL(join(piPackage(), "package.json")).href;
registerHooks({ resolve: (name, context, next) => next(name, name.startsWith("@earendil-works/") ? { ...context, parentURL } : context) });
const { prepareEnd } = await import("../src/turn.ts");

let ids = 0;
const entry = (fields) => ({ id: `e${ids++}`, ...fields });
const user = (content) => entry({ type: "message", message: { role: "user", content } });
const run = (name, args, text, more = {}) => {
	const id = `c${ids++}`;
	return [
		entry({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] } }),
		entry({ type: "message", message: { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError: false, ...more } }),
	];
};

test("a summary may lack sections, but not say nothing", () => {
	const whole = { summary: summaryText(), headed: true, missing: [] };
	assert.deepEqual(parseSummary(summaryText()), whole);
	assert.deepEqual(parseSummary(`Here it is:\n\`\`\`markdown\n${summaryText()}\n\`\`\``), whole);
	assert.deepEqual(parseSummary(summaryText().replace("## Next Move", "### **Next Move**:")), whole);
	assert.deepEqual(parseSummary(summaryText().replace("## Relevant Files\n- (none)", "")).missing, ["## Relevant Files"]);
	assert.deepEqual(parseSummary(summaryText().replace("## Next Move\n1. Continue", "## Next Move\n")).missing, ["## Next Move"], "an empty section");
	assert.deepEqual(parseSummary(summaryText("(none)")).missing, ["## Objective"], "every chat has an objective");
	const free = "The user wants the parser in Rust. ".repeat(6).trim();
	assert.deepEqual([parseSummary(free).summary, parseSummary(free).headed], [free, false]);
	for (const nothing of ["", "```\n```", "OK, I will go on with the parser and then run the tests.", "## Objective\n- (none)\n\n## Next Move\n1. (none)"]) {
		assert.equal(parseSummary(nothing), undefined, nothing);
	}
});

test("sections that were asked for are put in their places", () => {
	const first = parseSummary("The user wants a port.\n\n## Next Move\n1. Test it\n\n## Important Details\n\n## Work State\n- half done");
	assert.deepEqual(first.missing, ["## Objective", "## Important Details", "## Relevant Files"]);
	const asked = renderFollowUp(first.missing);
	assert.ok(asked.includes("## Objective\n- [what the user wants") && asked.includes("## Relevant Files\n- [file or directory path"));
	assert.doesNotMatch(asked, /## Next Move|## Work State|\{\{/);
	const reply = "Here:\n## Relevant Files\n- a.ts\n\n## Objective\n- Port it\n\n## Next Move\n1. Something else\n\n## Important Details\n(none)";
	assert.equal(
		withSections(first, reply),
		"The user wants a port.\n\n## Objective\n- Port it\n\n## Important Details\n(none)\n\n## Next Move\n1. Test it\n\n## Work State\n- half done\n\n## Relevant Files\n- a.ts",
	);
	assert.equal(withSections(first, "I cannot say."), "The user wants a port.\n\n## Next Move\n1. Test it\n\n## Important Details\n\n## Work State\n- half done");
});

test("names that nothing shows are marked, and a carried mark is checked again", () => {
	const text = summaryText("Fix `ghost_goal`", "\n- `real_name` calls `ghost_name`\n- see lib/ghost.py [unverified: old_name]");
	const marked = markUnverified(text, "real_name old_name", "/nonexistent");
	assert.match(marked, /- `real_name` calls ghost_name \[unverified: ghost_name\]/);
	assert.match(marked, /- see lib\/ghost\.py \[unverified: lib\/ghost\.py\]/);
	assert.match(marked, /Fix `ghost_goal`\n/);
	assert.match(marked, /Names marked \[unverified\]/);
	assert.equal(markUnverified(summaryText(), "", "/nonexistent"), summaryText());
	assert.match(markUnverified("The work:\n- see lib/ghost.py", "", "/nonexistent"), /ghost\.py \[unverified: lib\/ghost\.py\]/);
	assert.equal(markUnverified("", "", "/nonexistent"), "");
});

test("the prompt has no open placeholder and quotes text literally", () => {
	const prompt = renderPrompt('the user message that begins "$& {{focus}}"', "$1");
	assert.ok(prompt.includes('begins "$& {{focus}}"') && prompt.includes("focus on: $1"));
	assert.doesNotMatch(renderPrompt(undefined, undefined), /\{\{|undefined/);
});

test("runs are one record however they were piped, and edits make them stale", () => {
	assert.equal(commandKey("cargo test 2>&1 | tail -5"), commandKey("cargo test -- --nocapture"));
	assert.notEqual(commandKey("cargo test parser"), commandKey("cargo test"));
	assert.equal(commandKey("ls -la"), undefined);
	const kept = user("newest");
	const branch = [
		user("go"),
		...run("bash", { command: "cargo test" }, "error: oops\n\nCommand exited with code 101", { isError: true }),
		...run("bash", { command: "cargo test 2>&1 | tail -3" }, "test result: ok. 3 passed"),
		...run("bash", { command: "npm run build" }, "error TS2322: bad\n\nCommand exited with code 2", { isError: true }),
		...run("bash", { command: "pytest | head -1" }, "collecting"),
		...run("edit", { path: "/w/src/x.rs" }, "ok"),
		...run("read", { path: "README.md" }, "text"),
		kept,
	];
	const text = renderSummary("N", collectFacts(branch, kept.id, "/w"));
	assert.match(text, /last succeeded.*\n\n- `cargo test 2>&1 \| tail -3` \(passed before later file edits: run it again\)/);
	assert.match(text, /last run failed\n\n- `npm run build` → exit 2, before later file edits: error TS2322: bad/);
	assert.match(text, /was not visible\n\n- `pytest \| head -1`/);
	assert.match(text, /## Files modified\n\n- src\/x\.rs\n\n## Files read\n\n- README\.md/);
	assert.doesNotMatch(text, /newest/);
});

test("requests before a compaction by pi itself are read from the session", () => {
	const [first, second, third] = [user("the goal"), user("more"), user("kept")];
	const stock = entry({ type: "compaction", summary: "s", firstKeptEntryId: second.id, details: { readFiles: [], modifiedFiles: [] } });
	const facts = collectFacts([first, second, stock, third], third.id, "/w");
	assert.deepEqual(facts.requests, ["the goal", "more"]);
	const own = entry({ type: "compaction", summary: "s", firstKeptEntryId: third.id, details: { [DETAILS_KEY]: { facts } } });
	const last = user("last");
	assert.deepEqual(collectFacts([first, second, stock, third, own, last], last.id, "/w").requests, ["the goal", "more", "kept"]);
	assert.deepEqual(parseFacts(JSON.parse(JSON.stringify(facts))), facts);
	assert.equal(parseFacts({ v: 2 }), undefined);
});

test("over the budget only the longest requests are shortened, and no more than needed", () => {
	const goal = "Also:\nthe goal is to ship version 2.";
	const requests = ["first\nwhole", goal, `log\n${"x".repeat(9_000)}\nwhy?`, ...Array(20).fill(`more\n${"y".repeat(50)}`), "newest\nwhole"];
	const size = requests.join("").length;
	assert.doesNotMatch(renderRequests(requests, 0, size), /without their middle|left out/);
	const over = renderRequests(requests, 0, size - 1);
	assert.ok(over.length > size - 100, "nearly all of the budget is used");
	for (const [i, text] of requests.entries()) if (i !== 2) assert.ok(over.includes(`${i + 1}. ${text}`));
	assert.match(over, /3\. log\nx+\n\[… \d+ characters left out …\]\nx+\nwhy\?/);
	assert.match(over, /History: /);
	const cut = renderRequests(requests, 3, 300);
	assert.match(cut, /1\. first\nwhole\n\(… \d+ requests left out …\)\n/);
	assert.ok(cut.includes("27. newest\nwhole") && cut.length < 700);
});

test("two very long requests at the ends leave room for those between", () => {
	const goal = "The goal is to ship version 2.";
	const bounded = boundRequests(["a".repeat(5_000), goal, "b".repeat(5_000)], 0, 1_000);
	assert.equal(bounded.requests[1], goal);
	assert.equal(bounded.requestsOmitted, 0);
	assert.ok(bounded.requests.join("").length <= 1_000);
	assert.ok(boundRequests(["a".repeat(5_000)], 0, 1_000).requests[0].length <= 1_000);
});

test("a very long newest request does not push out an early goal among many requests", () => {
	const goal = "The real goal of this chat is to retire the old billing server.";
	const ordinary = Array.from({ length: 70 }, (_, i) => `Request ${i}: ${"please look at this part as well. ".repeat(8)}`);
	const all = ["Hello.", goal, ...ordinary, "z".repeat(40_000)];
	const { requests, requestsOmitted } = boundRequests(all, 0, 40_000);
	assert.equal(requestsOmitted, 0);
	assert.equal(requests.length, all.length);
	assert.equal(requests[1], goal);
	assert.ok(requests.join("").length <= 40_000);
	assert.ok(renderRequests(all, 0, 40_000).includes(`\n2. ${goal}\n`));
});

test("skill files and images do not hide who asked for what", () => {
	const skill = user('<skill name="tidy" location="/s/tidy.md">\nReferences are relative to /s.\n\nLong text\n</skill>\n\nthe parser');
	const image = { type: "image", data: "AA==", mimeType: "image/png" };
	const note = entry({ type: "custom", customType: ORIGIN_ENTRY, data: { hash: textHash("See this") } });
	const sent = user([{ type: "text", text: "See this" }, image]);
	const own = user([{ type: "text", text: "And this" }, image]);
	const kept = user("kept");
	const { requests } = collectFacts([skill, note, sent, own, kept], kept.id, "/w");
	assert.deepEqual(requests, ["/skill:tidy the parser", "And this\n[image]"]);
});

test("a difference between built and sent requests can be applied to a longer turn", () => {
	const m = (n) => ({ role: "user", content: String(n) });
	const built = { model: "x", messages: [m(1), m(2), m(3), m(4)], tools: ["a"], old: 1, max_tokens: 5 };
	const payload = { model: "x", messages: [m(1), m("2b"), m(4), m("new")], tools: ["b"], max_tokens: 9 };
	const delta = diff(built, { leafId: "l", model: "k", payload });
	const turn = { ...built, messages: [...built.messages, m(5)], max_tokens: 7 };
	assert.deepEqual(apply(turn, built, delta, 4), { model: "x", tools: ["b"], max_tokens: 7, messages: [...payload.messages, m(5)] });
	assert.ok(isEmpty(diff(built, { leafId: "l", model: "k", payload: { ...built, max_tokens: 1 } })));
});

test("a reply that ended early is left out, and decides whether the result before it was read", () => {
	const long = "x".repeat(50_000);
	const open = { type: "toolCall", id: "b", name: "bash", arguments: { command: "rm -r build" } };
	const kinds = [
		[[], false],
		[[{ type: "text", text: "" }], false],
		[[{ type: "thinking", thinking: "" }], false],
		[[{ type: "text", text: "It says" }], true],
		[[{ type: "thinking", thinking: "Hm." }], true],
		[[open], true],
	];
	for (const stopReason of ["aborted", "error"]) {
		for (const [content, read] of kinds) {
			for (const tight of [false, true]) {
				const label = JSON.stringify([stopReason, content, tight]);
				const messages = [
					{ role: "user", content: "Go." },
					{ role: "assistant", content: [{ type: "toolCall", id: "a", name: "read", arguments: {} }], stopReason: "toolUse" },
					{ role: "toolResult", toolCallId: "a", toolName: "read", content: [{ type: "text", text: long }] },
					{ role: "assistant", content, stopReason },
				];
				const out = prepareEnd(messages.map((message, index) => ({ index, message, kept: true })), {}, tight);
				assert.equal(out.length, 4, label);
				assert.ok(!out.some(({ message }) => message.stopReason === stopReason), label);
				assert.equal(textOf(out[3].message), "(The reply was interrupted.)", label);
				assert.equal(textOf(out[2].message) === long, read && !tight, label);
			}
		}
	}
});

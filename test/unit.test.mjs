import assert from "node:assert/strict";
import { test } from "node:test";
import { collectFacts, commandKey, DETAILS_KEY, parseFacts } from "../src/facts.ts";
import { renderRequests, renderSummary } from "../src/render.ts";
import { markUnverified, parseSummary, renderPrompt } from "../src/summary.ts";
import { apply, diff, isEmpty } from "../src/wire.ts";
import { summaryText } from "./support/mock.mjs";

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

test("a summary needs every section and an objective", () => {
	assert.ok("summary" in parseSummary(summaryText()));
	assert.ok("summary" in parseSummary(`Here it is:\n\`\`\`markdown\n${summaryText()}\n\`\`\``));
	assert.ok("summary" in parseSummary(summaryText().replace("## Next Move", "### **Next Move**:")));
	assert.deepEqual(parseSummary(summaryText().replace("## Relevant Files", "")), { missing: "## Relevant Files" });
	assert.deepEqual(parseSummary("I will go on with the task."), { missing: "## Objective" });
	assert.deepEqual(parseSummary(summaryText("(none)")), { missing: "text under ## Objective" });
});

test("names that nothing shows are marked, and a carried mark is checked again", () => {
	const text = summaryText("Fix `ghost_goal`", "\n- `real_name` calls `ghost_name`\n- see lib/ghost.py [unverified: old_name]");
	const marked = markUnverified(text, "real_name old_name", "/nonexistent");
	assert.match(marked, /- `real_name` calls ghost_name \[unverified: ghost_name\]/);
	assert.match(marked, /- see lib\/ghost\.py \[unverified: lib\/ghost\.py\]/);
	assert.match(marked, /Fix `ghost_goal`\n/);
	assert.match(marked, /Names marked \[unverified\]/);
	assert.equal(markUnverified(summaryText(), "", "/nonexistent"), summaryText());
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

test("over the budget the first and the newest request stay whole", () => {
	const requests = ["first\nwhole", ...Array.from({ length: 50 }, (_, i) => `middle ${i}\n${"x".repeat(100)}`), "newest\nwhole"];
	const shortened = renderRequests(requests, 0, 2_000);
	assert.ok(shortened.includes("1. first\nwhole") && shortened.includes("52. newest\nwhole"));
	assert.ok(shortened.includes("51. middle 49 …"));
	const cut = renderRequests(requests, 3, 300);
	assert.match(cut, /1\. first\nwhole\n\(… \d+ requests left out …\)\n/);
	assert.ok(cut.includes("55. newest\nwhole") && cut.length < 600);
	assert.ok(renderRequests(["a".repeat(5_000), "b".repeat(5_000)], 0, 1_000).length < 1_300);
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

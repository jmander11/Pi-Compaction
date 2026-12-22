// Adapted from exocortex (GPL-3.0-or-later), packages/mod-compaction/src/render.ts.
// See THIRD_PARTY_NOTICES.md.

import { boundRequests, type CommandRecord, type Facts, headAndTail, oneLine } from "./facts.ts";

/** The first section written from tracked facts: everything before it in a summary is the model's. */
export const FACTS_HEADING = "## User requests (verbatim, oldest first)";
const MODIFIED_HEADING = "## Files modified";
const READ_HEADING = "## Files read";
const FAILED_HEADING = "## Test and build commands whose last run failed";
const PASSED_HEADING = "## Test and build commands that last succeeded (no need to re-run unless something changed)";
const UNKNOWN_HEADING = "## Test and build commands whose result was not visible";

const SHORTENED_NOTE = "(The first and the newest request are whole; those between are cut to their first line.)";
/** Characters of requests in one summary, and at most about a tenth of the context window. */
const MAX_REQUESTS_CHARS = 40_000;
const REQUEST_CHARS_PER_WINDOW_TOKEN = 0.35;
const MAX_MODIFIED_FILES = 100;
const MAX_READ_FILES = 40;
const MAX_RUNS = 15;

/** The model's summary, followed by the tracked facts word for word. */
export function renderSummary(narrative: string, facts: Facts, contextWindow = 0): string {
	const budget =
		contextWindow > 0
			? Math.min(MAX_REQUESTS_CHARS, Math.floor(contextWindow * REQUEST_CHARS_PER_WINDOW_TOKEN))
			: MAX_REQUESTS_CHARS;
	const sections = [narrative, FACTS_HEADING, renderRequests(facts.requests, facts.requestsOmitted, budget)];
	if (facts.filesModified.length > 0) sections.push(MODIFIED_HEADING, list(facts.filesModified, MAX_MODIFIED_FILES));
	if (facts.filesRead.length > 0) sections.push(READ_HEADING, list(facts.filesRead, MAX_READ_FILES));
	const stale = (c: CommandRecord) => c.at < facts.lastEditAt;
	const add = (heading: string, outcome: CommandRecord["outcome"], line: (c: CommandRecord) => string) => {
		const all = facts.commands.filter((c) => c.outcome === outcome);
		if (all.length === 0) return;
		const kept = all.slice(-MAX_RUNS).map((c) => `- \`${c.command}\`${line(c)}`);
		const earlier = all.length - kept.length;
		sections.push(heading, [...(earlier > 0 ? [`- … and ${earlier} earlier`] : []), ...kept].join("\n"));
	};
	add(FAILED_HEADING, "failed", (c) => {
		const how = c.masked ? "errors in the output (exit code hidden by the pipe)" : `exit ${c.exitCode ?? "error"}`;
		return ` → ${how}${stale(c) ? ", before later file edits" : ""}${c.firstError ? `: ${c.firstError}` : ""}`;
	});
	add(PASSED_HEADING, "passed", (c) => (stale(c) ? " (passed before later file edits: run it again)" : ""));
	add(UNKNOWN_HEADING, "unknown", () => "");
	return sections.join("\n\n");
}

/**
 * The requests within the budget. Over it, the first and the newest stay whole and those between
 * are cut to their first line; over it still, the oldest of those are left out and counted. Each
 * keeps its number in the session.
 */
export function renderRequests(all: readonly string[], omittedBefore: number, budget: number): string {
	if (all.length === 0) return "(none recorded)";
	const size = all.reduce((sum, r) => sum + r.length, 0);
	if (omittedBefore === 0 && size <= budget) return all.map((r, i) => `${i + 1}. ${r}`).join("\n");
	const last = all.length - 1;
	// Two requests that together exceed the budget by themselves keep their beginnings and ends.
	const ends = (all[0] ?? "").length + (last > 0 ? (all[last] ?? "").length : 0);
	const end = (text: string) => (ends > budget ? headAndTail(text, Math.floor(budget / 2)) : text);
	const short = all.map((r, i) => (i === 0 || i === last ? end(r) : oneLine(r)));
	const { requests, requestsOmitted } = boundRequests(short, omittedBefore, budget);
	const lines = requests.map((r, i) => `${i === 0 ? 1 : i + 1 + requestsOmitted}. ${r}`);
	if (requestsOmitted > 0) lines.splice(1, 0, `(… ${requestsOmitted} requests left out …)`);
	return [ends > budget ? "(Shortened to fit.)" : SHORTENED_NOTE, ...lines].join("\n");
}

function list(paths: readonly string[], max: number): string {
	const kept = paths.slice(-max);
	const lines = [...kept].sort().map((path) => `- ${path}`);
	if (paths.length > kept.length) lines.push(`- … and ${paths.length - kept.length} more`);
	return lines.join("\n");
}

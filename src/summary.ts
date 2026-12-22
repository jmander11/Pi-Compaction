// The prompt, and the checks on the model's reply. Adapted from exocortex (GPL-3.0-or-later),
// packages/mod-compaction/src/narrative.ts. See THIRD_PARTY_NOTICES.md.

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { ungroundedReferences } from "./exocortex/output.ts";

const PROMPT = readFileSync(new URL("../prompts/summarize.md", import.meta.url), "utf8").trim();

/** The template's sections, in order. */
const SECTIONS = ["## Objective", "## Important Details", "## Work State", "## Next Move", "## Relevant Files"];
const OBJECTIVE = "## Objective";
const NEXT_MOVE = "## Next Move";
/** What belongs in each section, from the template. */
const TEMPLATE = blocksOf((/<template>\n([\s\S]*?)\n<\/template>/.exec(PROMPT)?.[1] ?? "").split("\n"));
const UNVERIFIED_MARK = /\s*\[unverified: ([^\]]*)\]/g;
export const UNVERIFIED_NOTE =
	"Names marked [unverified] were not found in the summarized conversation or in the workspace: check that they exist before relying on them.";

/**
 * Without this the summary says that the shortened results were incomplete, and the agent reads
 * the same files a second time.
 */
const SHORTENED =
	"\n- Some of the newest messages or tool results are marked as copies that lack their middle. They are like that only in this request, to save room: the agent has them whole and goes on from them right after your summary. Count them as received completely; never write that they were cut off, are incomplete or have to be read again, unless a tool itself says so at the end of its output.";

/** Without this the summary says that work it cannot see is still to be done. */
const leftOut = (what: string) =>
	`\n- The newest messages are not shown to you, for lack of room; the agent still has them. ${what ? `In them the work went on: ${what}. These calls have been carried out and their results are there. ` : ""}Never write that this is still to be done or was interrupted; the next move starts from it.`;

/** What the model has to know about the end of the conversation as this request shows it. */
export interface End {
	/** Some of the newest messages are shown without their middle. */
	readonly shortened?: boolean;
	/** What the messages say that are not shown (see `describeLeftOut`); undefined when all are. */
	readonly leftOut?: string | undefined;
}

/** Fills in the prompt. `keptStart` names the first message that stays, when the model can see it. */
export function renderPrompt(keptStart: string | undefined, focus: string | undefined, end: End = {}): string {
	const kept = keptStart
		? `Its most recent messages stay, starting with ${keptStart}. Use them to get the current state right, but do not retell them; if you are unsure whether something comes before that point, include it.`
		: "Only messages after the ones you can see stay.";
	const values: { [name: string]: string } = {
		kept,
		end: `${end.shortened ? SHORTENED : ""}${end.leftOut === undefined ? "" : leftOut(end.leftOut)}`,
		focus: focus ? `\n\nThe user asked this summary to focus on: ${focus}\nThis comes on top of the sections above; it does not replace them.` : "",
	};
	return PROMPT.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => values[name] ?? "");
}

/**
 * The least length of a reply that has none of the headings. An ordinary answer such as "I will go
 * on with the parser" stays below it; the shortest summaries seen of short sessions are about six
 * times as long.
 */
const MIN_FREE_CHARS = 200;

export interface Parsed {
	readonly summary: string;
	/** Whether it has any of the template's headings. */
	readonly headed: boolean;
	/** The template's sections that it leaves out or leaves empty. */
	readonly missing: readonly string[];
}

interface Block {
	/** The section's heading; undefined for text before the first one. */
	readonly heading: string | undefined;
	readonly lines: readonly string[];
}

function blocksOf(lines: readonly string[]): Block[] {
	const blocks: { heading: string | undefined; lines: string[] }[] = [];
	for (const line of lines) {
		if (SECTIONS.includes(line)) blocks.push({ heading: line, lines: [] });
		else if (blocks.length > 0) blocks.at(-1)?.lines.push(line);
		else blocks.push({ heading: undefined, lines: [line] });
	}
	return blocks;
}

function linesOf(blocks: readonly Block[]): string {
	return blocks.flatMap(({ heading, lines }) => (heading ? [heading, ...lines] : lines)).join("\n");
}

/** A reply's lines with the headings as in the template, without its tags or a code fence around it. */
function normalized(reply: string): string[] {
	const lines = reply
		.replace(/<\/?template>/g, "")
		.split("\n")
		.map((line) => {
			const heading = /^#{1,3}\s+\**([A-Za-z ]+?)\**:?\s*$/.exec(line.trim())?.[1]?.trim().toLowerCase();
			return SECTIONS.find((section) => section.slice(3).toLowerCase() === heading) ?? line.trimEnd();
		});
	const first = lines.findIndex((line) => SECTIONS.includes(line));
	// Before the first section of the template there is only a greeting; before another one there may be the objective.
	if (lines[first] === OBJECTIVE) lines.splice(0, first);
	while (/^(```\w*)?$/.test(lines[0] ?? "x")) lines.shift();
	while (/^(```)?$/.test(lines.at(-1) ?? "x")) lines.pop();
	return lines;
}

/** Whether a section says anything. "(none)" is an answer, except for the objective: every chat has one. */
function isFilled({ heading, lines }: Block): boolean {
	const text = lines.filter((line) => !line.startsWith("#")).join(" ");
	return /[\p{L}\p{N}]/u.test(heading === OBJECTIVE ? text.replace(/\(none\)/gi, "") : text);
}

/**
 * The reply as a summary. Undefined when it says nothing, or when it has none of the headings and
 * is too short to be a summary.
 */
export function parseSummary(reply: string): Parsed | undefined {
	const lines = normalized(reply);
	const summary = lines.join("\n");
	const blocks = blocksOf(lines);
	const headed = blocks.some((block) => block.heading);
	if (!headed && summary.length < MIN_FREE_CHARS) return undefined;
	if (!/\p{L}{3}/u.test(lines.filter((line) => !line.startsWith("#")).join(" ").replace(/\(none\)/gi, ""))) return undefined;
	const missing = SECTIONS.filter((section) => !blocks.some((block) => block.heading === section && isFilled(block)));
	return { summary, headed, missing };
}

/** Asks for the sections a summary left out, each with what belongs in it. */
export function renderFollowUp(missing: readonly string[]): string {
	const wanted = TEMPLATE.filter(({ heading }) => heading && missing.includes(heading));
	return `Your summary is kept, but it leaves out ${missing.length === 1 ? "a section" : `${missing.length} sections`} of the template. Go through the conversation again for exactly ${missing.length === 1 ? "this one" : "these"} and write only that, with the heading as shown and what belongs under it. Write "(none)" only if there is really nothing. Do not repeat the other sections and do not call a tool.\n\n${linesOf(wanted).trim()}`;
}

/** The summary with the sections of a later reply that it left out, each at its place in the template's order. */
export function withSections(first: Parsed, reply: string): string {
	const blocks = blocksOf(first.summary.split("\n"));
	const found = blocksOf(normalized(reply));
	for (const section of SECTIONS.filter((name) => first.missing.includes(name))) {
		const block = found.find((candidate) => candidate.heading === section && isFilled(candidate));
		if (!block) continue;
		const empty = blocks.findIndex(({ heading }) => heading === section);
		if (empty !== -1) blocks.splice(empty, 1);
		const before = SECTIONS.slice(0, SECTIONS.indexOf(section));
		const previous = blocks.findLastIndex(({ heading }) => heading !== undefined && before.includes(heading));
		const start = blocks.findIndex(({ heading }) => heading !== undefined);
		const at = previous !== -1 ? previous + 1 : start === -1 ? blocks.length : start;
		blocks.splice(at, 0, block);
	}
	return blocks
		.map((block) => linesOf([block]).trim())
		.filter((text) => text !== "")
		.join("\n\n");
}

/**
 * Marks file names and backticked names that are found neither in the conversation nor in the
 * workspace. The bullet stays, since it may be the next step. The objective is left alone, and
 * under "Next Move" a path whose directory exists is taken as a file to create.
 */
export function markUnverified(summary: string, evidence: string, cwd: string): string {
	let section: string | undefined;
	let marked = false;
	const lines = summary.split("\n").map((written) => {
		if (written.startsWith("## ")) section = written;
		if (section === OBJECTIVE || !/^\s*(-|\d+\.)\s/.test(written)) return written;
		// A mark copied from the previous summary is checked again, not trusted.
		const carried = [...written.matchAll(UNVERIFIED_MARK)].flatMap((match) => (match[1] ?? "").split(", "));
		const line = written.replace(UNVERIFIED_MARK, "");
		const missing = [
			...new Set([
				...ungroundedReferences(line, evidence, cwd),
				...carried.filter((name) => ungroundedReferences(`\`${name}\``, evidence, cwd).length > 0),
			]),
		].filter((name) => !(section === NEXT_MOVE && creatable(name, cwd)));
		if (missing.length === 0) return line;
		marked = true;
		return `${missing.reduce((text, name) => text.replaceAll(`\`${name}\``, name), line)} [unverified: ${missing.join(", ")}]`;
	});
	return marked ? `${lines.join("\n")}\n\n${UNVERIFIED_NOTE}` : lines.join("\n");
}

function creatable(name: string, cwd: string): boolean {
	if (!/^[\w./-]+$/.test(name) || !(name.includes("/") || /\.\w{1,5}$/.test(name))) return false;
	const path = resolve(cwd, name);
	const inside = relative(cwd, path);
	return !inside.startsWith("..") && !isAbsolute(inside) && existsSync(dirname(path));
}

/** Every string in a value, without marked lines: a name that is only marked is no evidence for itself. */
export function evidenceOf(value: unknown): string {
	const texts: string[] = [];
	const visit = (item: unknown): void => {
		if (typeof item === "string") texts.push(item);
		else if (typeof item === "object" && item !== null) for (const child of Object.values(item)) visit(child);
	};
	visit(value);
	return texts
		.join("\n")
		.split("\n")
		.filter((line) => !line.includes("[unverified:"))
		.join("\n");
}

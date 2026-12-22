// The prompt, and the checks on the model's reply. Adapted from exocortex (GPL-3.0-or-later),
// packages/mod-compaction/src/narrative.ts. See THIRD_PARTY_NOTICES.md.

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { ungroundedReferences } from "./exocortex/output.ts";

const PROMPT = readFileSync(new URL("../prompts/summarize.md", import.meta.url), "utf8").trim();

/** The template's sections, in order. */
const SECTIONS = ["## Objective", "## Important Details", "## Work State", "## Next Move", "## Relevant Files"];
const NEXT_MOVE = "## Next Move";
const UNVERIFIED_MARK = /\s*\[unverified: ([^\]]*)\]/g;
export const UNVERIFIED_NOTE =
	"Names marked [unverified] were not found in the summarized conversation or in the workspace: check that they exist before relying on them.";

/**
 * Without this the summary says that the shortened results were incomplete, and the agent reads
 * the same files a second time.
 */
const SHORTENED =
	"\n- Some of the newest messages or tool results are marked as copies that lack their middle. They are like that only in this request, to save room: the agent has them whole and goes on from them right after your summary. Count them as received completely; never write that they were cut off, are incomplete or have to be read again, unless a tool itself says so at the end of its output.";

/**
 * Fills in the prompt. `keptStart` names the first message that stays, when the model can see it;
 * `shortened` says that some of the newest messages are shown without their middle.
 */
export function renderPrompt(keptStart: string | undefined, focus: string | undefined, shortened = false): string {
	const kept = keptStart
		? `Its most recent messages stay, starting with ${keptStart}. Use them to get the current state right, but do not retell them; if you are unsure whether something comes before that point, include it.`
		: "Only messages after the ones you can see stay.";
	const values: { [name: string]: string } = {
		kept,
		shortened: shortened ? SHORTENED : "",
		focus: focus ? `\n\nThe user asked this summary to focus on: ${focus}\nThis comes on top of the sections above; it does not replace them.` : "",
	};
	return PROMPT.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => values[name] ?? "");
}

export type Parsed = { readonly summary: string } | { readonly missing: string };

/**
 * The reply as a summary: from the first section on, without the template's tags or a code fence
 * around it. Every section must be there and the objective must say something.
 */
export function parseSummary(reply: string): Parsed {
	const lines = reply
		.replace(/<\/?template>/g, "")
		.split("\n")
		.map((line) => {
			const heading = /^#{1,3}\s+\**([A-Za-z ]+?)\**:?\s*$/.exec(line.trim())?.[1]?.trim().toLowerCase();
			return SECTIONS.find((section) => section.slice(3).toLowerCase() === heading) ?? line.trimEnd();
		});
	const start = lines.indexOf(SECTIONS[0] as string);
	if (start === -1) return { missing: SECTIONS[0] as string };
	const body = lines.slice(start);
	while (/^(```)?$/.test(body.at(-1) ?? "x")) body.pop();
	const missing = SECTIONS.find((section) => !body.includes(section));
	if (missing) return { missing };
	const objective = body.slice(1, body.findIndex((line, i) => i > 0 && line.startsWith("## "))).join(" ");
	if (!/\p{L}{3}/u.test(objective.replace(/\(none\)/gi, ""))) return { missing: `text under ${SECTIONS[0]}` };
	return { summary: body.join("\n") };
}

/**
 * Marks file names and backticked names that are found neither in the conversation nor in the
 * workspace. The bullet stays, since it may be the next step. The objective is left alone, and
 * under "Next Move" a path whose directory exists is taken as a file to create.
 */
export function markUnverified(summary: string, evidence: string, cwd: string): string {
	let section = SECTIONS[0];
	let marked = false;
	const lines = summary.split("\n").map((written) => {
		if (written.startsWith("## ")) section = written;
		if (section === SECTIONS[0] || !/^\s*(-|\d+\.)\s/.test(written)) return written;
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

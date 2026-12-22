// Adapted from exocortex (GPL-3.0-or-later), packages/mod-compaction/src/facts.ts and compaction.ts.
// See THIRD_PARTY_NOTICES.md. Here the facts are read from pi's session entries, so a restart, a
// resumed session or another branch needs no state of its own.

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, relative } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { firstErrorLine } from "./exocortex/output.ts";
import { maskedFailure, outcomeOf, type ToolOutcome, verifyingRun } from "./exocortex/runs.ts";
import { shellCommands } from "./exocortex/shell.ts";

export const FACTS_VERSION = 1;
/** The key of this extension's part of a compaction entry's `details`. */
export const DETAILS_KEY = "piCompaction";
/** Custom entry that marks the next matching user message as sent by an extension. It never reaches the model. */
export const ORIGIN_ENTRY = "pi-compaction-origin";

const MAX_COMMAND_CHARS = 300;
const MAX_ERROR_CHARS = 300;
const MAX_PATH_CHARS = 1_024;
const MAX_RUN_RECORDS = 40;
const MAX_PATHS = 300;
/** Characters of requests kept with a compaction. */
const MAX_KEPT_REQUEST_CHARS = 120_000;
/** One request longer than this keeps its beginning and its end. */
export const MAX_REQUEST_CHARS = 40_000;
/** No request is cut shorter than this; when that is not enough, requests are left out. */
const MIN_SHORTENED_CHARS = 160;

/** The last run of one test or build command. */
export interface CommandRecord {
	/** What makes two command lines the same run (see {@link commandKey}). */
	readonly key: string;
	readonly command: string;
	/** `unknown`: a pipe hid the exit code and the output does not show how the run ended. */
	readonly outcome: "passed" | "failed" | "unknown";
	readonly exitCode: number | null;
	/** It failed behind a pipe: the exit code was the pipe's last command's. */
	readonly masked: boolean;
	readonly firstError: string | null;
	/** Orders the records, and against {@link Facts.lastEditAt}. */
	readonly at: number;
}

export interface Facts {
	readonly v: typeof FACTS_VERSION;
	/** Every user request summarized away so far, oldest first. */
	readonly requests: readonly string[];
	/** Requests no longer kept: they came after the first one. */
	readonly requestsOmitted: number;
	readonly filesModified: readonly string[];
	readonly filesRead: readonly string[];
	readonly commands: readonly CommandRecord[];
	readonly lastEditAt: number;
	readonly clock: number;
}

const EMPTY: Facts = {
	v: FACTS_VERSION,
	requests: [],
	requestsOmitted: 0,
	filesModified: [],
	filesRead: [],
	commands: [],
	lastEditAt: 0,
	clock: 0,
};

type Fields = { readonly [key: string]: unknown };

export function isRecord(value: unknown): value is Fields {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function textHash(text: string): string {
	return createHash("sha256").update(text.trim()).digest("hex");
}

/** The text of a message's content, with a mark for each image. */
export function textOf(content: unknown, imageMark = "[image]"): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (part?.type === "text" ? String(part.text) : part?.type === "image" ? imageMark : ""))
		.filter((text) => text !== "")
		.join("\n");
}

/** A message that began with `/skill:name` holds the skill's file; what the user typed is put back. */
function withoutSkillText(text: string): string {
	const skill = /^<skill name="([^"]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/.exec(text);
	return skill ? `/skill:${skill[1]} ${skill[2] ?? ""}`.trim() : text;
}

/**
 * The facts of a branch when everything before `firstKeptEntryId` is about to be summarized away.
 *
 * Requests are those before the kept messages: the kept ones stay in the conversation and are
 * counted by the next compaction. Files and runs are those of the whole branch so far. The newest
 * compaction that carries facts is the start; compactions by pi itself are read through, because
 * pi keeps the entries they summarized.
 */
export function collectFacts(branch: readonly SessionEntry[], firstKeptEntryId: string, cwd: string): Facts {
	let start = -1;
	let before = EMPTY;
	for (let i = branch.length - 1; i >= 0 && start === -1; i--) {
		const entry = branch[i] as SessionEntry;
		if (entry.type !== "compaction" || !isRecord(entry.details)) continue;
		const own = entry.details[DETAILS_KEY];
		const facts = isRecord(own) ? parseFacts(own["facts"]) : undefined;
		if (facts) {
			start = i;
			before = facts;
		}
	}
	const position = (id: string | null | undefined) => branch.findIndex((entry) => entry.id === id);
	const previous = branch[start];
	const keptBefore = previous?.type === "compaction" ? position(previous.firstKeptEntryId) : 0;
	const requestsFrom = keptBefore === -1 ? start + 1 : keptBefore;
	const keptNow = position(firstKeptEntryId);
	const requestsTo = keptNow === -1 ? branch.length : keptNow;

	const edits = new Map<string, unknown>();
	for (const entry of branch) if (entry.type === "context_edit") edits.set(entry.targetId, entry.replacement);

	const requests = [...before.requests];
	const fromExtension: string[] = [];
	for (const [i, entry] of branch.slice(0, requestsTo).entries()) {
		if (entry.type === "custom" && entry.customType === ORIGIN_ENTRY && isRecord(entry.data)) {
			fromExtension.push(String(entry.data["hash"]));
		}
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const edit = edits.get(entry.id);
		if (edit === null) continue;
		const content = isRecord(edit) ? edit["content"] : entry.message.content;
		const text = withoutSkillText(textOf(content).trim());
		// The note is made from the text alone, before pi adds the images.
		const sent = fromExtension.indexOf(textHash(textOf(content, "")));
		if (sent !== -1) fromExtension.splice(sent, 1);
		else if (text !== "" && i >= requestsFrom) requests.push(headAndTail(text, MAX_REQUEST_CHARS));
	}

	let { clock, lastEditAt } = before;
	let commands = before.commands;
	let modified = before.filesModified;
	let read = before.filesRead;
	const see = (tool: ToolOutcome) => {
		const record = commandRecord(tool, clock + 1);
		const path = tool.input["path"];
		if (record) {
			clock += 1;
			commands = mergeCommands(commands, [record]);
		} else if (tool.isError || typeof path !== "string" || path === "") {
			return;
		} else if (tool.toolName === "edit" || tool.toolName === "write") {
			clock += 1;
			lastEditAt = clock;
			modified = mergePaths(modified, [spelled(path, cwd)]);
		} else if (tool.toolName === "read") {
			read = mergePaths(read, [spelled(path, cwd)]);
		}
	};
	const calls = new Map<string, Fields>();
	for (const entry of branch.slice(start + 1)) {
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "assistant") {
			for (const block of message.content) if (block.type === "toolCall") calls.set(block.id, block.arguments);
		} else if (message.role === "bashExecution" && !message.excludeFromContext) {
			see({
				toolName: "bash",
				input: { command: message.command },
				isError: (message.exitCode ?? 0) !== 0 || message.cancelled,
				exitCode: message.exitCode ?? null,
				output: message.output,
			});
		} else if (message.role === "toolResult") {
			const output = textOf(message.content);
			see({
				toolName: message.toolName,
				input: calls.get(message.toolCallId) ?? {},
				isError: message.isError,
				exitCode: exitCodeOf(message, output),
				output,
			});
			// Calls a script made through pi's code mode are recorded on the script's result.
			const nested = (message as { nestedCalls?: { calls?: unknown } }).nestedCalls?.calls;
			for (const call of Array.isArray(nested) ? nested : []) {
				if (!isRecord(call) || call["name"] === "bash" || !isRecord(call["arguments"])) continue;
				const failed = call["isError"] === true;
				see({ toolName: String(call["name"]), input: call["arguments"], isError: failed, exitCode: null, output: "" });
			}
		}
	}
	const bounded = boundRequests(requests, before.requestsOmitted);
	return {
		v: FACTS_VERSION,
		requests: bounded.requests,
		requestsOmitted: bounded.requestsOmitted,
		filesModified: modified,
		filesRead: read.filter((path) => !modified.includes(path)),
		commands,
		lastEditAt,
		clock,
	};
}

function exitCodeOf(message: object, output: string): number | null {
	const structured = (message as { structuredContent?: unknown }).structuredContent;
	const code = isRecord(structured) ? structured["exit_code"] : undefined;
	if (typeof code === "number") return code;
	const printed = /(?:^|\n)Command exited with code (\d+)\s*$/.exec(output)?.[1];
	return printed === undefined ? null : Number(printed);
}

/** A path as one spelling: relative inside the working directory, otherwise absolute. */
function spelled(raw: string, cwd: string): string {
	let path = raw.startsWith("@") ? raw.slice(1) : raw;
	if (path === "~" || path.startsWith("~/")) path = join(homedir(), path.slice(1));
	if (!isAbsolute(path)) return normalize(path);
	const inside = relative(cwd, path);
	return inside !== "" && !inside.startsWith("..") && !isAbsolute(inside) ? inside : normalize(path);
}

/**
 * What makes two command lines the same run: the kind, the directory it `cd`s into and its words
 * without options, however the output was piped. `cargo test` and `cargo test 2>&1 | tail` are one
 * run; `cargo test parser` is another. Undefined when the line runs neither tests nor a build.
 */
export function commandKey(command: string): string | undefined {
	const run = verifyingRun(command);
	if (!run) return undefined;
	const cd = shellCommands(command)?.findLast((c) => c.words[0] === "cd");
	const words = run.bare.split(" ").filter((word) => !word.startsWith("-"));
	return `${run.kind}\n${cd?.words.at(-1) ?? ""}\n${words.join(" ")}`;
}

function commandRecord(tool: ToolOutcome, at: number): CommandRecord | undefined {
	const command = tool.input["command"];
	if (tool.toolName !== "bash" || typeof command !== "string") return undefined;
	const key = commandKey(command);
	if (key === undefined) return undefined;
	const outcome = outcomeOf(tool);
	return {
		key,
		command: command.replace(/\s+/g, " ").trim().slice(0, MAX_COMMAND_CHARS),
		outcome,
		exitCode: tool.exitCode,
		masked: maskedFailure(tool),
		firstError: outcome === "failed" ? (firstErrorLine(tool.output)?.line.slice(0, MAX_ERROR_CHARS) ?? null) : null,
		at,
	};
}

/** The last run of each command across both lists, oldest first, cut to the newest. */
function mergeCommands(a: readonly CommandRecord[], b: readonly CommandRecord[]): CommandRecord[] {
	const byKey = new Map<string, CommandRecord>();
	for (const record of [...a, ...b]) {
		const known = byKey.get(record.key);
		if (!known || record.at >= known.at) byKey.set(record.key, record);
	}
	return [...byKey.values()].sort((x, y) => x.at - y.at).slice(-MAX_RUN_RECORDS);
}

/** Both lists' paths, each once and in the order of their last mention, cut to the newest. */
function mergePaths(a: readonly string[], b: readonly string[]): string[] {
	return [...a.filter((path) => !b.includes(path)), ...b].slice(-MAX_PATHS);
}

/** A text of at most `max` characters: its beginning and its end, with a mark for what is missing. */
export function headAndTail(text: string, max: number): string {
	if (text.length <= max) return text;
	const mark = (left: number) => `\n[… ${left} characters left out …]\n`;
	const half = Math.max(0, Math.floor((max - mark(text.length).length) / 2));
	return `${text.slice(0, half)}${mark(text.length - 2 * half)}${text.slice(text.length - half)}`;
}

/** The longest that texts may be so that all fit in `room` characters together, when the longest are cut first. */
function longestFitting(texts: readonly string[], room: number): number {
	const fits = (max: number) => texts.reduce((sum, text) => sum + Math.min(text.length, max), 0) <= room;
	let low = MIN_SHORTENED_CHARS;
	let high = Math.max(low, ...texts.map((text) => text.length));
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (fits(middle)) low = middle;
		else high = middle - 1;
	}
	return low;
}

/**
 * The requests within `max` characters. Over the limit, the longest of those between the first and
 * the newest lose their middle, only as much as needed. The first and the newest stay whole, unless
 * that leaves the others less than a quarter of the limit, or less than their shortest forms need
 * (up to three quarters). When even short beginnings and ends
 * do not fit, the oldest between the first and the newest are left out and counted.
 */
export function boundRequests(
	requests: readonly string[],
	omitted: number,
	max = MAX_KEPT_REQUEST_CHARS,
): { readonly requests: string[]; readonly requestsOmitted: number; readonly shortened: boolean } {
	const size = (texts: readonly string[]) => texts.reduce((sum, text) => sum + text.length, 0);
	if (size(requests) <= max) return { requests: [...requests], requestsOmitted: omitted, shortened: false };
	const between = requests.slice(1, -1);
	const ends = [requests[0] ?? "", ...(requests.length > 1 ? [requests.at(-1) ?? ""] : [])];
	const cut = (texts: readonly string[], room: number) => {
		const longest = longestFitting(texts, room);
		return texts.map((text) => headAndTail(text, longest));
	};
	// Many requests need more than a quarter: enough for each one's shortest form, up to three quarters.
	const reserve = Math.max(max / 4, Math.min((max * 3) / 4, between.length * MIN_SHORTENED_CHARS));
	const [first = "", ...newest] = cut(ends, max - Math.min(size(between), Math.floor(reserve)));
	const room = max - size([first, ...newest]);
	const middle = cut(between, room);
	let left = size(middle);
	let drop = 0;
	while (left > room && drop < middle.length) left -= (middle[drop++] ?? "").length;
	return { requests: [first, ...middle.slice(drop), ...newest], requestsOmitted: omitted + drop, shortened: true };
}

function strings(value: unknown, maxChars: number, maxCount: number): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((item): item is string => typeof item === "string" && item !== "" && item.length <= maxChars)
		.slice(-maxCount);
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function parseCommand(value: unknown): CommandRecord[] {
	if (!isRecord(value)) return [];
	const { command, outcome, exitCode, firstError, at } = value;
	if (typeof command !== "string" || command.length > MAX_COMMAND_CHARS) return [];
	if (outcome !== "passed" && outcome !== "failed" && outcome !== "unknown") return [];
	return [
		{
			key: typeof value["key"] === "string" ? value["key"] : command,
			command,
			outcome,
			exitCode: typeof exitCode === "number" ? exitCode : null,
			masked: value["masked"] === true,
			firstError: typeof firstError === "string" ? firstError.slice(0, MAX_ERROR_CHARS) : null,
			at: count(at),
		},
	];
}

/**
 * Facts read back from a compaction entry. The session file may come from another version or have
 * been edited: what has the right shape is taken, the rest is skipped.
 */
export function parseFacts(value: unknown): Facts | undefined {
	if (!isRecord(value) || value["v"] !== FACTS_VERSION) return undefined;
	const commands = Array.isArray(value["commands"]) ? value["commands"].flatMap(parseCommand) : [];
	const requests = strings(value["requests"], MAX_REQUEST_CHARS + 100, 10_000);
	const bounded = boundRequests(requests, count(value["requestsOmitted"]));
	return {
		v: FACTS_VERSION,
		requests: bounded.requests,
		requestsOmitted: bounded.requestsOmitted,
		filesModified: strings(value["filesModified"], MAX_PATH_CHARS, MAX_PATHS),
		filesRead: strings(value["filesRead"], MAX_PATH_CHARS, MAX_PATHS),
		commands: mergeCommands(commands, []),
		lastEditAt: count(value["lastEditAt"]),
		clock: Math.max(count(value["clock"]), ...commands.map((c) => c.at)),
	};
}

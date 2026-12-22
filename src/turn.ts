// The summary turn: the conversation as the model has it, and one message asking for the summary.

import type { Api, AssistantMessage, Message, Model, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { buildSessionProjection, convertToLlm, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { headAndTail, textOf } from "./facts.ts";

/** One message of the conversation and the session entry it comes from. */
export interface Item {
	readonly index: number;
	readonly message: Message;
	/** It stays in the conversation after the compaction. */
	readonly kept: boolean;
	/** Only the summary turn shows it without its middle. */
	readonly shortened?: boolean;
}

/** Characters shown of all tool results and messages the model has not answered yet. */
const MAX_UNSENT_CHARS = 16_000;
/** The same when the context is so full that messages would have to be left out otherwise. */
export const FEW_UNSENT_CHARS = 4_000;
const MIN_UNSENT_CHARS = 400;
const MAX_NAMED = 8;
const MAX_NAMED_CHARS = 100;
/** As in pi's own estimate for messages the server has not counted yet. */
const CHARS_PER_TOKEN = 3.5;
const IMAGE_CHARS = 4_800;

/** The conversation as pi would send it next, by entry. */
export function conversation(branch: readonly SessionEntry[], firstKeptEntryId: string, blockImages: boolean): Item[] {
	const position = new Map(branch.map((entry, index) => [entry.id, index]));
	const entries = buildSessionProjection([...branch]).entries;
	const firstKept = entries.findIndex((entry) => entry.sourceEntry.id === firstKeptEntryId);
	return entries.flatMap((entry, at) =>
		convertToLlm(entry.messages).map((message) => ({
			index: position.get(entry.sourceEntry.id) ?? branch.length,
			message: blockImages ? withoutImages(message) : message,
			kept: firstKept !== -1 && at >= firstKept,
		})),
	);
}

/** What pi's "block images" setting does to a message before it is sent. */
function withoutImages(message: Message): Message {
	if ((message.role !== "user" && message.role !== "toolResult") || !Array.isArray(message.content)) return message;
	if (!message.content.some((part) => part.type === "image")) return message;
	const note = "Image reading is disabled.";
	const content = message.content
		.map((part) => (part.type === "image" ? { type: "text" as const, text: note } : part))
		.filter((part, i, all) => {
			const before = all[i - 1];
			return !(part.type === "text" && part.text === note && before?.type === "text" && before.text === note);
		});
	return { ...message, content } as Message;
}

/** The last reply that finished: what the server has cached reaches at least to the request before it. */
export function lastReply(items: readonly Item[]): AssistantMessage | undefined {
	const item = items.findLast(({ message }) => message.role === "assistant" && isFinished(message));
	return item?.message as AssistantMessage | undefined;
}

function isFinished(message: AssistantMessage): boolean {
	return message.stopReason !== "error" && message.stopReason !== "aborted";
}

/**
 * Prepares the end of the conversation for the summary turn.
 * - Tool results and messages that were never sent stay in the conversation word for word after
 *   the compaction. Long ones are shortened here, since they are not cached and may be what
 *   filled the context.
 * - Pi never sends a reply that was interrupted or failed, whatever it contains, and did not run its
 *   tool calls, so it is left out here too. If it has any content, the server had read what came
 *   before it, which is then repeated whole for the cache. Without content nothing may have been
 *   sent: that is what stays behind when the user stops a compaction within a turn.
 * - A short reply takes its place at the end: the instruction would otherwise join the user's
 *   message, which is already cached.
 *
 * With `tight`, room matters more than the cache: less is left of long texts, and what no finished
 * reply has answered is shortened too.
 */
export function prepareEnd(items: readonly Item[], model: Model<Api>, tight = false): Item[] {
	const unsentChars = tight ? FEW_UNSENT_CHARS : MAX_UNSENT_CHARS;
	const sent = items.findLastIndex(
		({ message }) => message.role === "assistant" && (isFinished(message) || (!tight && hasContent(message))),
	);
	const unsent = items.slice(sent + 1).filter(({ message, kept }) => kept && isInput(message));
	const share = Math.max(MIN_UNSENT_CHARS, Math.floor(unsentChars / Math.max(1, unsent.length)));
	const out = items
		.map((item, i) => (i > sent && item.kept && isInput(item.message) ? shortened(item, share) : item))
		.filter(({ message }) => message.role !== "assistant" || isFinished(message));
	const last = items.at(-1);
	if (last?.message.role === "assistant" && !isFinished(last.message)) {
		out.push({ index: last.index, kept: true, message: replyNote(model, "(The reply was interrupted.)") });
	}
	return out;
}

/** Whether the model had begun to answer. Pi can store an interrupted reply with one empty text. */
function hasContent(message: AssistantMessage): boolean {
	return message.content.some((part) => part.type === "toolCall" || (part.type === "text" ? part.text : part.thinking) !== "");
}

function isInput(message: Message): message is UserMessage | ToolResultMessage {
	return message.role === "user" || message.role === "toolResult";
}

function shortened(item: Item, max: number): Item {
	const message = item.message as UserMessage | ToolResultMessage;
	const text = textOf(message.content);
	const hasImage = Array.isArray(message.content) && message.content.some((part) => part.type === "image");
	if (text.length <= max && !hasImage) return item;
	const note = "(Context manager: only this copy lacks its middle; the whole text stays in the conversation.)";
	const content = [{ type: "text" as const, text: `${note}\n${headAndTail(text, max)}` }];
	return { ...item, shortened: true, message: { ...message, content } as Message };
}

function replyNote(model: Model<Api>, text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** The tokens of a conversation: what the server last reported, and an estimate of what came after. */
export function estimateTokens(messages: readonly Message[]): number {
	const { counted, estimated } = tokensOf(messages);
	return counted + estimated;
}

export function tokensOf(messages: readonly Message[]): { readonly counted: number; readonly estimated: number } {
	let newest = Number.NEGATIVE_INFINITY;
	let counted = 0;
	let from = 0;
	for (const [i, message] of messages.entries()) {
		if (message.role === "assistant" && isFinished(message) && message.timestamp >= newest) {
			const { totalTokens, input, output, cacheRead, cacheWrite } = message.usage;
			const tokens = totalTokens || input + output + cacheRead + cacheWrite;
			if (tokens > 0) [counted, from] = [tokens, i + 1];
		}
		newest = Math.max(newest, message.timestamp);
	}
	return { counted, estimated: sizeOf(messages.slice(from)) };
}

/** An estimate from the text alone. A reply's reported usage includes the whole conversation before it. */
export function sizeOf(messages: readonly Message[]): number {
	return Math.ceil(messages.reduce((sum, message) => sum + charsOf(message), 0) / CHARS_PER_TOKEN);
}

function charsOf(message: Message): number {
	if (message.role === "system") return JSON.stringify(message).length;
	if (typeof message.content === "string") return message.content.length;
	return message.content.reduce(
		(sum, part) => sum + (part.type === "image" ? IMAGE_CHARS : JSON.stringify(part).length),
		0,
	);
}

/**
 * Drops messages from the end until at most `maxTokens` are left. Only messages that stay in the
 * conversation are dropped, so nothing is lost, and what is left is still the beginning of the
 * cached conversation. A tool call and its results go together. Undefined when that is not enough.
 */
export function fitting(items: readonly Item[], maxTokens: number): Item[] | undefined {
	const left = [...items];
	while (estimateTokens(left.map((item) => item.message)) > maxTokens) {
		let dropped = left.pop();
		if (!dropped?.kept) return undefined;
		while (dropped?.message.role === "toolResult") {
			dropped = left.pop();
			if (!dropped?.kept) return undefined;
		}
	}
	return left.length > 0 ? left : undefined;
}

/** How the prompt names the first message that stays; undefined when the model cannot see it. */
export function describeStart(items: readonly Item[]): string | undefined {
	const message = items.find((item) => item.kept && item.message.role !== "system")?.message;
	if (!message || message.role === "system") return undefined;
	const start = (text: string) => JSON.stringify(text.trim().replace(/\s+/g, " ").slice(0, 120));
	const text = textOf(message.content).trim();
	if (text !== "") return `the ${message.role} message that begins ${start(text)}`;
	const call = message.role === "assistant" ? message.content.find((part) => part.type === "toolCall") : undefined;
	return call?.type === "toolCall"
		? `the assistant message that calls ${call.name} with ${start(JSON.stringify(call.arguments))}`
		: undefined;
}

/** The tool calls and user messages among messages that the model cannot see, in a few words each. */
export function describeLeftOut(items: readonly Item[]): string {
	const short = (text: string) => JSON.stringify(text.trim().replace(/\s+/g, " ").slice(0, MAX_NAMED_CHARS));
	const names = items.flatMap(({ message }) => {
		if (message.role === "user") return [`the user wrote ${short(textOf(message.content))}`];
		if (message.role !== "assistant") return [];
		return message.content.flatMap((part) => (part.type === "toolCall" ? [`${part.name} ${short(JSON.stringify(part.arguments))}`] : []));
	});
	const shown = names.slice(0, MAX_NAMED);
	return shown.join("; ") + (names.length > shown.length ? `; and ${names.length - shown.length} more` : "");
}

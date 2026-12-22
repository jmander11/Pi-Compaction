// Asks for the summary as the next turn of the conversation, and asks again when that is sensible.

import {
	type Api,
	type AssistantMessage,
	isContextOverflow,
	isRetryableAssistantError,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type Usage,
} from "@earendil-works/pi-ai";
import { textOf } from "./facts.ts";
import { parseSummary, renderPrompt } from "./summary.ts";
import { describeStart, estimateTokens, fitting, type Item, sizeOf } from "./turn.ts";
import type { Payload, Streamer } from "./wire.ts";

/** Tokens a reply may use at first, thinking included. Cut off, it is asked for once more with twice as many. */
const REPLY_TOKENS = 16_384;
/**
 * The least room a reply gets, and what is left unused beside it for a wrong estimate. The first
 * that the messages which may be dropped can make room for is used: a short summary is better
 * than none in a full context.
 */
const ROOMS = [
	{ reply: 8_192, margin: 4_096 },
	{ reply: 4_096, margin: 2_048 },
	{ reply: 2_048, margin: 1_024 },
];
/** How much is dropped from the end each time the server says the prompt is too long. */
const OVERFLOW_STEP_TOKENS = 8_192;
/** Wordings of "the prompt is too long" that pi does not know, such as a gateway's copy of the server's text without its code. */
const PROMPT_TOO_LONG = /exceed\w*\b.{0,40}\b(max[_ ]?context|context[_ ](length|window|size))/i;
/** Times a reply that is no summary is corrected. */
const MAX_CORRECTIONS = 2;
/**
 * Asks a NInfer server to answer on a copy of the cached conversation. Otherwise the summary turn
 * moves the cached state behind the instruction, and after an aborted or failed compaction the next
 * message finds nothing of the conversation. Other servers ignore the field or reject it.
 */
const APART = { ninfer: { cache_write: false } };
/** Waits before a request that failed for a passing reason is sent again. */
const RETRY_DELAYS_MS = (process.env["PI_COMPACTION_TEST_DELAYS_MS"] ?? "2000,10000,30000").split(",").map(Number);

export interface Ask {
	readonly stream: Streamer;
	readonly model: Model<Api>;
	readonly items: readonly Item[];
	readonly options: SimpleStreamOptions;
	readonly focus: string | undefined;
	readonly signal: AbortSignal;
	/** Turns the request pi built into the one that continues the cached conversation. */
	readonly finish: (payload: unknown) => Payload | undefined;
	readonly progress: (text: string) => void;
	/** No second try after a failure: an earlier compaction of this conversation failed as well. */
	readonly once: boolean;
}

export interface Summary {
	readonly summary: string;
	readonly usage: Usage;
	readonly prompt: PromptUse;
	readonly requests: number;
}

export type Answer = Summary | { readonly failed: string };

/** Prompt tokens of the first answered request, and how many of them were cached. */
export interface PromptUse {
	readonly total: number;
	readonly cached: number;
}

export async function askForSummary(ask: Ask): Promise<Answer> {
	const { model, signal } = ask;
	const window = model.contextWindow > 0 ? model.contextWindow : Number.POSITIVE_INFINITY;
	const most = model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY;
	let wanted = Math.min(REPLY_TOKENS, most);
	/** The limit at which a reply was cut off; the second try needs more. */
	let cutAt = 0;
	let dropped = 0;
	let corrections = 0;
	let failures = 0;
	let requests = 0;
	let usage: Usage | undefined;
	let prompt: PromptUse | undefined;
	let extra: Message[] = [];
	let apart = model.api === "openai-completions";

	for (;;) {
		const own = sizeOf(extra) + Math.ceil(renderPrompt("x".repeat(200), ask.focus, true).length / 3.5);
		const rooms = cutAt > 0 ? [2, 1.5, 1.25].map((times) => ({ reply: Math.ceil(cutAt * times), margin: 1_024 })) : ROOMS;
		let items: Item[] | undefined;
		let maxTokens = 0;
		for (const { reply, margin } of rooms) {
			const room = window - margin - dropped - own;
			items = fitting(ask.items, room - Math.min(reply, wanted));
			if (!items) continue;
			maxTokens = Math.floor(Math.min(wanted, room - estimateTokens(items.map((item) => item.message))));
			break;
		}
		if (!items) {
			const why = cutAt > 0 ? "the summary was cut off and there is no room for a longer one" : "the context has no room left for a summary";
			return { failed: why };
		}
		const messages = items.map((item) => item.message);
		const instruction: Message = {
			role: "user",
			content: [{ type: "text", text: renderPrompt(describeStart(items), ask.focus, items.some((item) => item.shortened)) }],
			timestamp: Date.now(),
		};
		const onPayload = (payload: unknown) => {
			const turn = withLimit(ask.finish(payload) ?? (payload as Payload), maxTokens);
			return apart ? { ...turn, ...APART } : turn;
		};
		const reply = await ask
			.stream(
				model,
				{ messages: [...messages, instruction, ...extra] },
				{ ...ask.options, signal, maxTokens, onPayload },
			)
			.result();
		requests += 1;
		if (signal.aborted) return { failed: "aborted" };
		usage = usage ? sum(usage, reply.usage) : reply.usage;
		if (reply.stopReason === "error" || reply.stopReason === "aborted") {
			if (isContextOverflow(reply, model.contextWindow) || PROMPT_TOO_LONG.test(reply.errorMessage ?? "")) {
				dropped += OVERFLOW_STEP_TOKENS;
				continue;
			}
			// The field may be the reason: a server can reject it, or have no room for a second copy.
			const withField = apart;
			apart = false;
			const delay = RETRY_DELAYS_MS[failures];
			if (ask.once || delay === undefined || !isRetryableAssistantError(reply)) {
				if (withField) continue;
				return { failed: brief(reply) };
			}
			failures += 1;
			ask.progress(`the request failed; trying again in ${Math.ceil(delay / 1000)} s`);
			await sleep(delay, signal);
			if (signal.aborted) return { failed: "aborted" };
			continue;
		}
		prompt ??= {
			total: reply.usage.input + reply.usage.cacheRead + reply.usage.cacheWrite,
			cached: reply.usage.cacheRead,
		};
		if (reply.stopReason === "length") {
			// A reply cut off at its limit is never used. Reasoning counts towards the limit, so it may
			// have used all of it. The second limit may exceed the model's `maxTokens` in pi's settings,
			// which is often only pi's default: at worst the server refuses it.
			if (cutAt > 0) return { failed: `the summary was cut off at ${cutAt} and again at ${maxTokens} tokens` };
			cutAt = maxTokens;
			wanted = maxTokens * 2;
			ask.progress("the summary was cut off; asking again with a larger limit");
			continue;
		}
		const calls = reply.content.filter((part) => part.type === "toolCall");
		const parsed = parseSummary(textOf(reply.content));
		if (calls.length === 0 && "summary" in parsed) return { summary: parsed.summary, usage, prompt, requests };
		if (corrections === MAX_CORRECTIONS || ask.once) {
			const why = calls.length > 0 ? "called a tool" : "did not follow the template";
			return { failed: `the model ${why} instead of writing the summary` };
		}
		corrections += 1;
		ask.progress("the reply was not a summary; asking again");
		// The answer and the correction continue the same cached turn.
		extra = [...extra, reply, ...correction(reply, "missing" in parsed ? parsed.missing : undefined)];
	}
}

/** Pi leaves more room unused than a full context has: the limit is the one worked out here. */
function withLimit(payload: Payload, maxTokens: number): Payload {
	const field = ["max_tokens", "max_completion_tokens"].find((name) => name in payload);
	return field ? { ...payload, [field]: maxTokens } : payload;
}

function correction(reply: AssistantMessage, missing: string | undefined): Message[] {
	const again = "Write the summary now, exactly in the structure of the template, and nothing else.";
	const timestamp = Date.now();
	const calls = reply.content.filter((part) => part.type === "toolCall");
	if (calls.length > 0) {
		return calls.map((call) => ({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: `Tools are off for this reply; the call was not run. ${again}` }],
			isError: true,
			timestamp,
		}));
	}
	const text = `That was not the summary${missing ? ` (missing: ${missing})` : ""}. ${again}`;
	return [{ role: "user", content: [{ type: "text", text }], timestamp }];
}

function brief(reply: AssistantMessage): string {
	return (reply.errorMessage ?? "the request failed").replace(/\s+/g, " ").slice(0, 200);
}

function sum(a: Usage, b: Usage): Usage {
	return {
		...b,
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		totalTokens: a.totalTokens + b.totalTokens,
		cost: {
			input: a.cost.input + b.cost.input,
			output: a.cost.output + b.cost.output,
			cacheRead: a.cost.cacheRead + b.cost.cacheRead,
			cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
			total: a.cost.total + b.cost.total,
		},
	};
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", done);
	});
}

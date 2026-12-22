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
import { type Parsed, parseSummary, renderFollowUp, renderPrompt, withSections } from "./summary.ts";
import { describeLeftOut, describeStart, estimateTokens, fitting, type Item, sizeOf, tokensOf } from "./turn.ts";
import type { Payload, Streamer } from "./wire.ts";

/** Tokens a reply may use at first, thinking included. Cut off, it is asked for once more with twice as many. */
const REPLY_TOKENS = 16_384;
/** The least room a reply gets as long as no message is left out: a summary has up to about 3,000 tokens. */
const LEAST_REPLIES = [8_192, 4_096];
/** The share of what is only estimated that is left unused, for a wrong estimate. */
const MARGIN_SHARE = 0.25;
const LEAST_MARGIN = 512;
/**
 * The least room and margin when messages are left out, which is the last resort: the request then
 * ends before the point up to which the server has the conversation, and some servers can continue
 * only from there and read everything again. The first that the messages which may be left out can
 * make room for is used: a short summary is better than none in a full context.
 */
const ROOMS = [
	{ reply: 8_192, margin: 4_096 },
	{ reply: 4_096, margin: 2_048 },
	{ reply: 2_048, margin: 1_024 },
];
/** How much less is asked for after the server says that the prompt is too long. It doubles each time. */
const OVERFLOW_STEP_TOKENS = 8_192;
/** Times the prompt is sent again after that: each one can be a whole upload. */
const MAX_OVERFLOWS = 5;
/** Wordings of "the prompt is too long" that pi does not know, such as a gateway's copy of the server's text without its code. */
const PROMPT_TOO_LONG = /exceed\w*\b.{0,40}\b(max[_ ]?context|context[_ ](length|window|size))/i;
/** Times a reply that called a tool or says nothing is corrected. */
const MAX_CORRECTIONS = 2;
/**
 * Asks a NInfer server to answer on a copy of the cached conversation. Otherwise the summary turn
 * moves the cached state behind the instruction, and after an aborted or failed compaction the next
 * message finds nothing of the conversation. Other servers ignore the field or reject it.
 */
const APART = { ninfer: { cache_write: false } };
const TOO_BUSY = /\b429\b/;
/** Waits before a request that failed for a passing reason is sent again. */
const RETRY_DELAYS_MS = (process.env["PI_COMPACTION_TEST_DELAYS_MS"] ?? "2000,10000,30000").split(",").map(Number);

export interface Ask {
	readonly stream: Streamer;
	readonly model: Model<Api>;
	readonly items: readonly Item[];
	/** The same with less of the results that were never sent. */
	readonly fewer: readonly Item[];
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
	/** Why the model was asked again, once for each time. Failed requests are not among them. */
	readonly askedAgain: readonly string[];
}

export type Answer = Summary | { readonly failed: string };

/** Prompt tokens of the first answered request, and how many of them were cached. */
export interface PromptUse {
	readonly total: number;
	readonly cached: number;
}

export async function askForSummary(ask: Ask): Promise<Answer> {
	const { model, signal } = ask;
	/** The room for prompt and reply. It shrinks when the server refuses a prompt that should have fitted. */
	let window = model.contextWindow > 0 ? model.contextWindow : Number.POSITIVE_INFINITY;
	const most = model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY;
	let wanted = Math.min(REPLY_TOKENS, most);
	/** The limit at which a reply was cut off; the second try needs more. */
	let cutAt = 0;
	let overflows = 0;
	let corrections = 0;
	let failures = 0;
	let busy = 0;
	let requests = 0;
	let usage: Usage | undefined;
	let prompt: PromptUse | undefined;
	let extra: Message[] = [];
	let apart = true;
	/** A text without headings that was asked for again. It is used when the model has nothing better. */
	let earlier: Parsed | undefined;
	/** The summary whose missing sections were asked for. The next reply ends it, whatever it is. */
	let partial: Parsed | undefined;
	const askedAgain: string[] = [];
	const used = (summary: string): Answer => ({ summary, usage: usage as Usage, prompt: prompt as PromptUse, requests, askedAgain });

	for (;;) {
		const least = cutAt > 0 ? [2, 1.5, 1.25].map((times) => Math.ceil(cutAt * times)) : LEAST_REPLIES;
		const rooms = cutAt > 0 ? least.map((reply) => ({ reply, margin: 1_024 })) : ROOMS;
		const instruct = (shown: readonly Item[]): Message => {
			const hidden = ask.items.slice(shown.length);
			const end = { shortened: shown.some((item) => item.shortened), leftOut: hidden.length > 0 ? describeLeftOut(hidden) : undefined };
			return userMessage(renderPrompt(describeStart(shown), ask.focus, end));
		};
		let fitted: { readonly items: readonly Item[]; readonly maxTokens: number } | undefined;
		for (const reply of least) {
			for (const items of [ask.items, ask.fewer]) {
				const { counted, estimated } = tokensOf(items.map((item) => item.message));
				const uncounted = estimated + sizeOf([instruct(items), ...extra]);
				const left = window - counted - uncounted - Math.ceil(LEAST_MARGIN + uncounted * MARGIN_SHARE);
				if (left >= Math.min(reply, wanted)) fitted ??= { items, maxTokens: Math.floor(Math.min(wanted, left)) };
			}
		}
		// Sections are asked for only in the whole conversation: the summary there is does without them.
		if (partial && !fitted) return used(partial.summary);
		for (const { reply, margin } of fitted ? [] : rooms) {
			// The instruction is longest when all messages that stay are left out.
			const longest = instruct(ask.items.filter((item) => !item.kept));
			const room = window - margin - sizeOf([longest, ...extra]);
			const items = fitting(ask.items, room - Math.min(reply, wanted));
			if (!items) continue;
			fitted = { items, maxTokens: Math.floor(Math.min(wanted, room - estimateTokens(items.map((item) => item.message)))) };
			break;
		}
		if (!fitted) {
			const why = cutAt > 0 ? "the summary was cut off and there is no room for a longer one" : "the context has no room left for a summary";
			return { failed: why };
		}
		const { items, maxTokens } = fitted;
		const messages = items.map((item) => item.message);
		const instruction = instruct(items);
		const onPayload = (payload: unknown) => {
			const turn = ask.finish(payload) ?? (payload as Payload);
			if (model.api !== "openai-completions") return turn;
			return { ...withLimit(turn, maxTokens), ...(apart ? APART : {}) };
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
		const called = reply.content.some((part) => part.type === "toolCall");
		if (partial) return used(reply.stopReason === "stop" && !called ? withSections(partial, textOf(reply.content)) : partial.summary);
		if (reply.stopReason === "error" || reply.stopReason === "aborted") {
			if (isContextOverflow(reply, model.contextWindow) || PROMPT_TOO_LONG.test(reply.errorMessage ?? "")) {
				if (overflows === MAX_OVERFLOWS) return { failed: brief(reply) };
				// The window is unknown or set too large: what was just refused is a better bound.
				const refused = estimateTokens(messages) + sizeOf([instruction, ...extra]) + maxTokens;
				window = Math.min(window, refused) - OVERFLOW_STEP_TOKENS * 2 ** overflows;
				overflows += 1;
				continue;
			}
			const delay = RETRY_DELAYS_MS[failures];
			const passing = isRetryableAssistantError(reply);
			// The field may be the reason: a server can reject it, or have no room for a second copy. It goes
			// after the second 429, or the first if only one try is left; lost connections and 5xx leave it.
			if (TOO_BUSY.test(reply.errorMessage ?? "")) busy += 1;
			const last = ask.once || failures === RETRY_DELAYS_MS.length - 1;
			const withoutField = apart && (!passing || busy > 1 || (last && busy > 0));
			if (withoutField) apart = false;
			if (ask.once || delay === undefined || !passing) {
				if (withoutField) continue;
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
		const parsed = parseSummary(textOf(reply.content));
		if (parsed && !called) {
			if (parsed.headed && parsed.missing.length > 0) {
				// A section that was left out is one the model has not thought about, so it is asked for by name.
				partial = parsed;
				const names = parsed.missing.map((section) => section.slice(3)).join(", ");
				askedAgain.push(`missing: ${names}`);
				ask.progress(`the summary lacks ${names}; asking for that`);
				extra = [...extra, reply, userMessage(renderFollowUp(parsed.missing))];
				continue;
			}
			if (parsed.headed || earlier) return used(parsed.summary);
			earlier = parsed;
		}
		if (corrections === (ask.once ? 1 : MAX_CORRECTIONS)) {
			if (earlier) return used(earlier.summary);
			return { failed: called ? "the model called a tool instead of writing the summary" : "the model wrote no summary" };
		}
		corrections += 1;
		askedAgain.push(called ? "tool call" : parsed ? "no headings" : "no summary");
		ask.progress("the reply was not a summary; asking again");
		// The answer and the correction continue the same cached turn.
		extra = [...extra, reply, ...correction(reply)];
	}
}

/**
 * Pi leaves more room unused than a full context has: the limit is the one worked out here. Only for
 * chat completions: with other APIs pi adds the room for thinking to the limit, which has to stay.
 */
function withLimit(payload: Payload, maxTokens: number): Payload {
	const field = ["max_tokens", "max_completion_tokens"].find((name) => name in payload);
	return field ? { ...payload, [field]: maxTokens } : payload;
}

function correction(reply: AssistantMessage): Message[] {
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
	return [userMessage(`That was not the summary: it has none of the template's headings. ${again}`)];
}

function userMessage(text: string): Message {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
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

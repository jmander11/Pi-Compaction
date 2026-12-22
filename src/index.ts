import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { type Answer, askForSummary, type PromptUse, type Summary } from "./ask.ts";
import { collectFacts, DETAILS_KEY, ORIGIN_ENTRY, textHash } from "./facts.ts";
import { renderSummary } from "./render.ts";
import { evidenceOf, markUnverified } from "./summary.ts";
import { conversation, FEW_UNSENT_CHARS, type Item, lastReply, prepareEnd } from "./turn.ts";
import { COMMAND, registerView, SHORTCUT } from "./view.ts";
import { apply, dryRun, hasCacheMarks, modelKey, sharedMessages, type Payload, WIRE_ENTRY, WireTracker } from "./wire.ts";

/** After a failed automatic compaction, the context must grow by this much before the next one is tried. */
const GROWTH_AFTER_FAILURE_TOKENS = 4_096;
/** Pi's default for `httpIdleTimeoutMs`, and what it uses for 0 and "disabled". */
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const NO_TIMEOUT_MS = 2_147_483_647;

/**
 * Compaction as the next turn of the conversation. While this extension is loaded it handles every
 * compaction, and pi's own summary is never used: when no summary can be had, the compaction is
 * cancelled and the conversation stays as it is.
 */
export default function piCompaction(pi: ExtensionAPI): void {
	const wire = new WireTracker();
	/** The context's size at the last compaction that failed. */
	let failedAt: number | undefined;
	/** The headers of the last ordinary request as other extensions left them. Only in memory: they can hold a login. */
	let headers: SentHeaders | undefined;
	registerView(pi);

	pi.on("session_start", () => {
		wire.forget();
		failedAt = undefined;
		headers = undefined;
	});

	pi.on("input", (event) => {
		// The session does not say who sent a user message, so this is noted beside it.
		if (event.source === "extension") pi.appendEntry(ORIGIN_ENTRY, { hash: textHash(event.text) });
	});

	pi.on("before_provider_headers", (event, ctx) => {
		// The object itself is kept: handlers of extensions loaded later still change it.
		headers = ctx.model ? { model: modelKey(ctx.model), values: event.headers } : undefined;
	});

	pi.on("before_provider_request", (event, ctx) => {
		wire.record(ctx, event.payload);
	});

	pi.on("agent_settled", async (_event, ctx) => {
		const model = ctx.model;
		if (!model) return;
		const branch = ctx.sessionManager.getBranch();
		const items = conversation(branch, "", blocksImages(pi));
		await wire.persist(branch, model, builder(ctx, model, items, optionsFor(pi, ctx, items)), (delta) =>
			pi.appendEntry(WIRE_ENTRY, delta),
		);
	});

	pi.on("session_before_compact", async (event, ctx) => {
		const { preparation, reason, signal } = event;
		const tokens = preparation.tokensBefore;
		if (reason === "threshold" && failedAt !== undefined) {
			// Between two turns pi asks every time. A smaller context means it was compacted or changed.
			if (tokens >= failedAt && tokens < failedAt + GROWTH_AFTER_FAILURE_TOKENS) return { cancel: true };
		}
		// An error that leaves this handler would make pi write its own summary: every one is a failed compaction.
		let failure: string;
		try {
			const answer = await summarize(pi, ctx, wire, headers, event, failedAt !== undefined && reason === "threshold");
			if (!("failed" in answer)) {
				const compaction = compactionOf(answer, event, ctx);
				if (signal.aborted) return { cancel: true };
				failedAt = undefined;
				tell(ctx, successText(answer.prompt, answer.askedAgain), "info");
				return { compaction };
			}
			failure = answer.failed;
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error);
		}
		if (signal.aborted) return { cancel: true };
		failedAt = tokens;
		tell(ctx, failureText(failure), "error");
		return { cancel: true };
	});
}

type Headers = { [name: string]: string | null };

interface SentHeaders {
	readonly model: string;
	readonly values: Headers;
}

interface CompactEvent {
	readonly preparation: { readonly firstKeptEntryId: string; readonly tokensBefore: number };
	readonly branchEntries: readonly SessionEntry[];
	readonly customInstructions?: string | undefined;
	readonly signal: AbortSignal;
}

/** The compaction pi saves: the model's summary, followed by the tracked facts. */
function compactionOf(answer: Summary, event: CompactEvent, ctx: ExtensionContext) {
	const { firstKeptEntryId, tokensBefore } = event.preparation;
	const facts = collectFacts(event.branchEntries, firstKeptEntryId, ctx.cwd);
	return {
		summary: renderSummary(answer.summary, facts, ctx.model?.contextWindow),
		firstKeptEntryId,
		tokensBefore,
		usage: answer.usage,
		details: {
			readFiles: [...facts.filesRead],
			modifiedFiles: [...facts.filesModified],
			[DETAILS_KEY]: { facts, prompt: answer.prompt, requests: answer.requests, askedAgain: answer.askedAgain },
		},
	};
}

async function summarize(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	wire: WireTracker,
	headers: SentHeaders | undefined,
	event: CompactEvent,
	once: boolean,
): Promise<Answer> {
	const model = ctx.model;
	if (!model) return { failed: "no model is selected" };
	const branch = event.branchEntries;
	const all = conversation(branch, event.preparation.firstKeptEntryId, blocksImages(pi));
	const options = optionsFor(pi, ctx, all);
	const build = builder(ctx, model, all, options);
	const known = await wire.delta(branch, model, build);
	const ordinary = known?.built ?? (model.api === "openai-completions" ? await build(branch.length) : undefined);
	const answer = await askForSummary({
		stream: (...args) => ctx.modelRegistry.streamSimple(...args),
		model,
		items: prepareEnd(all, model),
		fewer: prepareEnd(all, model, FEW_UNSENT_CHARS),
		options: { ...options, ...connectionOf(pi), ...headersFor(model, headers) },
		focus: event.customInstructions?.trim() || undefined,
		signal: event.signal,
		once,
		finish: (payload) => {
			const turn = payload as Payload;
			if (!ordinary || !Array.isArray(turn["messages"]) || hasCacheMarks(turn)) return undefined;
			return apply(turn, ordinary, known?.delta, sharedMessages(turn, ordinary));
		},
		progress: (text) => tell(ctx, `Compaction: ${text}.`, "info"),
	});
	if ("failed" in answer) return answer;
	const evidence = evidenceOf([all.map((item) => item.message), event.customInstructions]);
	return { ...answer, summary: markUnverified(answer.summary, evidence, ctx.cwd) };
}

/** Builds the ordinary request for the conversation up to an entry, without sending it. */
function builder(ctx: ExtensionContext, model: Model<Api>, items: readonly Item[], options: SimpleStreamOptions) {
	return (leafIndex: number): Promise<Payload | undefined> =>
		dryRun(
			(...args) => ctx.modelRegistry.streamSimple(...args),
			model,
			items.filter((item) => item.index <= leafIndex).map((item) => item.message),
			options,
		);
}

/** The options of an ordinary request that change what is sent. The thinking level is that of the last reply: it is part of the cached prompt. */
function optionsFor(pi: ExtensionAPI, ctx: ExtensionContext, items: readonly Item[]): SimpleStreamOptions {
	const reply = lastReply(items) as { thinkingLevel?: ReturnType<ExtensionAPI["getThinkingLevel"]> } | undefined;
	const level = reply?.thinkingLevel ?? pi.getThinkingLevel();
	const { thinkingBudgets, transport } = pi.getSettings();
	return {
		sessionId: ctx.sessionManager.getSessionId(),
		disableContinuation: true,
		...(level === "off" ? {} : { reasoning: level }),
		...(thinkingBudgets ? { thinkingBudgets } : {}),
		...(transport ? { transport } : {}),
	};
}

/** Sends the headers of the last ordinary request again, but never to another model's server. */
function headersFor(model: Model<Api>, sent: SentHeaders | undefined) {
	if (!sent || sent.model !== modelKey(model)) return {};
	return { transformHeaders: async (): Promise<Headers> => ({ ...sent.values }) };
}

/** Pi's settings for the connection, which it adds only to ordinary requests. */
function connectionOf(pi: ExtensionAPI) {
	const { httpIdleTimeoutMs, retry } = pi.getSettings();
	const { timeoutMs, maxRetries, maxRetryDelayMs } = retry?.provider ?? {};
	const idle = httpIdleTimeoutMs === undefined ? DEFAULT_IDLE_TIMEOUT_MS : Number(httpIdleTimeoutMs) || NO_TIMEOUT_MS;
	return {
		timeoutMs: timeoutMs ?? idle,
		...(maxRetries === undefined ? {} : { maxRetries }),
		...(maxRetryDelayMs === undefined ? {} : { maxRetryDelayMs }),
	};
}

function blocksImages(pi: ExtensionAPI): boolean {
	return pi.getSettings().images?.blockImages ?? false;
}

function successText({ total, cached }: PromptUse, askedAgain: readonly string[]): string {
	const all = total.toLocaleString("en");
	const again = askedAgain.length > 0 ? ` The model had to be asked again (${askedAgain.join("; ")}).` : "";
	return (cached > 0
		? `Compaction: ${cached.toLocaleString("en")} of ${all} prompt tokens came from the cache.`
		: `Compaction: ${all} prompt tokens; the server reported none of them as cached.`) + again + ` Read the summary with /${COMMAND} or ${SHORTCUT}.`;
}

function failureText(why: string): string {
	return (
		`Compaction failed: ${why}. The conversation is unchanged. Run /compact to try again. ` +
		"If the context is full, switch to a model with a larger window first, or start pi without this extension to use its own summary."
	);
}

/** Shows a message. Never throws: a message that cannot be shown must not change what happens. */
function tell(ctx: ExtensionContext, text: string, kind: "info" | "error"): void {
	try {
		if (ctx.hasUI) ctx.ui.notify(text, kind);
		else if (kind === "error") process.stderr.write(`${text}\n`);
	} catch {
		// Nowhere left to show it.
	}
}

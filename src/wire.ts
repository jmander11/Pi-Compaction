// What the server has cached is the last request as it was sent, after every other extension had
// changed it. The summary turn is built from the session, which does not show those changes. This
// file keeps the difference, so that the summary turn begins with exactly the same messages.

import { isDeepStrictEqual } from "node:util";
import type { Api, AssistantMessageEventStream, Message, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./facts.ts";

export type Payload = { readonly [field: string]: unknown };
export type Streamer = (
	model: Model<Api>,
	context: { messages: Message[] },
	options: SimpleStreamOptions,
) => AssistantMessageEventStream;

/** Custom entry with the difference between the session and what was sent. It never reaches the model. */
export const WIRE_ENTRY = "pi-compaction-wire";
/** A difference larger than this is kept in memory only. */
const MAX_DELTA_CHARS = 400_000;

/** Fields that belong to one answer, not to the cached prompt. */
const PER_REPLY = new Set([
	"messages",
	"max_tokens",
	"max_completion_tokens",
	"thinking_token_budget",
	"stream",
	"stream_options",
]);

/** The last ordinary request, with the entry the session ended at when it was sent. */
export interface SentRequest {
	readonly leafId: string;
	readonly model: string;
	readonly payload: Payload;
}

/** How a sent request differs from the one built from the session. */
export interface Delta {
	readonly v: 1;
	readonly leafId: string;
	readonly model: string;
	/** From here on, `remove` built messages were sent as `insert`. In order; positions are those of the built messages. */
	readonly messages: readonly { readonly at: number; readonly remove: number; readonly insert: readonly unknown[] }[];
	readonly set: Payload;
	readonly unset: readonly string[];
}

export function modelKey(model: Model<Api>): string {
	return [model.provider, model.id, model.api, model.baseUrl].join("\n");
}

class Stop extends Error {}

/** Has pi build the request for `messages` without sending it. Undefined when pi cannot build it. */
export async function dryRun(
	stream: Streamer,
	model: Model<Api>,
	messages: Message[],
	options: SimpleStreamOptions,
): Promise<Payload | undefined> {
	let built: unknown;
	const onPayload = (payload: unknown): never => {
		built = payload;
		throw new Stop();
	};
	await stream(model, { messages }, { ...options, onPayload })
		.result()
		.catch(() => undefined);
	return isRecord(built) ? built : undefined;
}

function messagesOf(payload: Payload): readonly unknown[] {
	return Array.isArray(payload["messages"]) ? payload["messages"] : [];
}

/** Cache marks move with every request and are placed by pi: such payloads are used as pi builds them. */
export function hasCacheMarks(payload: Payload): boolean {
	return JSON.stringify(payload).includes('"cache_control":{');
}

export function diff(built: Payload, sent: SentRequest): Delta {
	const from = messagesOf(built);
	const to = messagesOf(sent.payload);
	const changes: { at: number; remove: number; insert: unknown[] }[] = [];
	let i = 0;
	let j = 0;
	while (i < from.length || j < to.length) {
		if (i < from.length && j < to.length && isDeepStrictEqual(from[i], to[j])) {
			i++;
			j++;
			continue;
		}
		// The nearest pair that matches again; without one, the rest was replaced.
		let next: [number, number] = [from.length, to.length];
		search: for (let distance = 1; distance <= 40; distance++) {
			for (let skip = 0; skip <= distance; skip++) {
				const a = i + skip;
				const b = j + distance - skip;
				if (a < from.length && b < to.length && isDeepStrictEqual(from[a], to[b])) {
					next = [a, b];
					break search;
				}
			}
		}
		changes.push({ at: i, remove: next[0] - i, insert: to.slice(j, next[1]) });
		[i, j] = next;
	}
	const set: { [field: string]: unknown } = {};
	for (const [field, value] of Object.entries(sent.payload)) {
		if (!PER_REPLY.has(field) && !isDeepStrictEqual(value, built[field])) set[field] = value;
	}
	const unset = Object.keys(built).filter((field) => !PER_REPLY.has(field) && !(field in sent.payload));
	return { v: 1, leafId: sent.leafId, model: sent.model, messages: changes, set, unset };
}

export function isEmpty(delta: Delta): boolean {
	return delta.messages.length === 0 && Object.keys(delta.set).length === 0 && delta.unset.length === 0;
}

/**
 * The summary turn as it is sent: its messages with the changes other extensions made to the ones
 * it repeats, and every field but the reply's own limits as in the ordinary request `built`.
 * `shared` is how many leading messages the turn has in common with the request `delta` describes.
 */
export function apply(turn: Payload, built: Payload, delta: Delta | undefined, shared: number): Payload {
	const own = Object.entries(turn).filter(([field]) => PER_REPLY.has(field));
	const ordinary = Object.entries(built).filter(([field]) => !PER_REPLY.has(field) && !delta?.unset.includes(field));
	const messages = [...messagesOf(turn)];
	for (const change of [...(delta?.messages ?? [])].reverse()) {
		// A turn that ends earlier than the sent request takes only the changes that lie inside it.
		if (change.at + change.remove <= shared) messages.splice(change.at, change.remove, ...change.insert);
	}
	return { ...Object.fromEntries(ordinary), ...delta?.set, ...Object.fromEntries(own), messages };
}

/** How many leading messages two payloads have in common. */
export function sharedMessages(a: Payload, b: Payload): number {
	const [x, y] = [messagesOf(a), messagesOf(b)];
	let n = 0;
	while (n < x.length && n < y.length && isDeepStrictEqual(x[n], y[n])) n++;
	return n;
}

export class WireTracker {
	private sent: SentRequest | undefined;

	/** An ordinary request is about to be sent. */
	record(ctx: ExtensionContext, payload: unknown): void {
		const leafId = ctx.sessionManager.getLeafId();
		const model = ctx.model;
		this.sent =
			model?.api === "openai-completions" && leafId && isRecord(payload) && Array.isArray(payload["messages"])
				? { leafId, model: modelKey(model), payload }
				: undefined;
	}

	forget(): void {
		this.sent = undefined;
	}

	/**
	 * The difference that applies to a branch: that of the last request when this process sent it,
	 * otherwise the one kept in the session. Undefined when nothing is known or the context has
	 * been compacted or edited since.
	 */
	async delta(
		branch: readonly SessionEntry[],
		model: Model<Api>,
		build: (leafIndex: number) => Promise<Payload | undefined>,
	): Promise<{ readonly delta: Delta; readonly built: Payload } | undefined> {
		if (model.api !== "openai-completions") return undefined;
		const kept = storedDelta(branch);
		for (const source of [this.sent, kept]) {
			if (!source || source.model !== modelKey(model)) continue;
			if (!isCurrent(branch, source)) continue;
			const built = await build(branch.findIndex((entry) => entry.id === source.leafId));
			if (!built || hasCacheMarks(built)) return undefined;
			return { delta: "payload" in source ? diff(built, source) : source, built };
		}
		return undefined;
	}

	/** Keeps the last request's difference in the session, when it has one or the one kept is outdated. */
	async persist(
		branch: readonly SessionEntry[],
		model: Model<Api>,
		build: (leafIndex: number) => Promise<Payload | undefined>,
		append: (data: Delta) => void,
	): Promise<void> {
		const sent = this.sent;
		if (!sent) return;
		const found = await this.delta(branch, model, build);
		if (!found || this.sent !== sent || found.delta.leafId !== sent.leafId) return;
		const stored = storedDelta(branch);
		const text = contentOf(found.delta);
		const known = stored && isCurrent(branch, stored) ? contentOf(stored) : undefined;
		if (known === undefined ? isEmpty(found.delta) : known === text) return;
		if (text.length > MAX_DELTA_CHARS) return;
		append(found.delta);
	}
}

/** Whether the branch still contains the request's last entry, with no compaction or edit after it. */
function isCurrent(branch: readonly SessionEntry[], source: { readonly leafId: string }): boolean {
	const leaf = branch.findIndex((entry) => entry.id === source.leafId);
	if (leaf === -1) return false;
	return !branch.slice(leaf + 1).some((entry) => entry.type === "compaction" || entry.type === "context_edit");
}

function storedDelta(branch: readonly SessionEntry[]): Delta | undefined {
	const entry = branch.findLast((e) => e.type === "custom" && e.customType === WIRE_ENTRY);
	return entry?.type === "custom" ? parseDelta(entry.data) : undefined;
}

/** What a difference says, without the request it was taken from. */
function contentOf(delta: Delta): string {
	return JSON.stringify([delta.model, delta.messages, delta.set, delta.unset]);
}

function parseDelta(value: unknown): Delta | undefined {
	if (!isRecord(value) || value["v"] !== 1) return undefined;
	const { leafId, model, messages, set, unset } = value;
	const valid =
		typeof leafId === "string" &&
		typeof model === "string" &&
		Array.isArray(messages) &&
		messages.every(
			(m) => isRecord(m) && Number.isInteger(m["at"]) && Number.isInteger(m["remove"]) && Array.isArray(m["insert"]),
		) &&
		isRecord(set) &&
		!Object.keys(set).some((field) => PER_REPLY.has(field)) &&
		Array.isArray(unset);
	return valid ? (value as unknown as Delta) : undefined;
}

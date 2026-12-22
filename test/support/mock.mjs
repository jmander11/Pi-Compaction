// An OpenAI-style chat completions server on 127.0.0.1. Each request is answered by the test's
// `reply` function; prompts are kept, and the prefix shared with an earlier one is reported as cached.

import { createServer } from "node:http";

const CHARS_PER_TOKEN = 4;

export async function startMock(reply) {
	const requests = [];
	const mock = { requests, reply, window: Number.POSITIVE_INFINITY, authorization: [], headers: [], most: 0 };
	let open = 0;
	const server = createServer(async (request, response) => {
		let text = "";
		for await (const part of request) text += part;
		const body = JSON.parse(text);
		mock.authorization.push(request.headers.authorization);
		mock.headers.push(request.headers);
		open += 1;
		mock.most = Math.max(mock.most, open);
		response.on("close", () => {
			open -= 1;
		});
		// Pi may drop a request before it has read the answer.
		response.on("error", () => {});
		const whole = JSON.stringify([body.tools ?? null, ...body.messages]).slice(0, -1);
		const total = Math.ceil(whole.length / CHARS_PER_TOKEN);
		const cached = Math.floor(Math.max(0, ...requests.map((r) => common(r.prompt, whole))) / CHARS_PER_TOKEN);
		const record = { body, prompt: whole, total, cached, summary: isSummary(body) };
		requests.push(record);
		const error = (status, message) => {
			response.writeHead(status, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message, type: "error" } }));
		};
		if (total > mock.window) {
			const text = `This model's maximum context length is ${mock.window} tokens, but you requested ${total} tokens.`;
			return error(400, mock.tooLong?.(total) ?? text);
		}
		const answer = await mock.reply(record, requests.length - 1);
		if (answer.status) return error(answer.status, answer.error ?? "server error");
		if (answer.wait) await answer.wait;
		response.writeHead(200, { "content-type": "text/event-stream" });
		const send = (choice, more) =>
			response.write(`data: ${JSON.stringify({ id: "mock", object: "chat.completion.chunk", model: body.model, choices: choice ? [{ index: 0, ...choice }] : [], ...more })}\n\n`);
		if (answer.reasoning) send({ delta: { reasoning_content: answer.reasoning } });
		if (answer.text) send({ delta: { content: answer.text } });
		if (answer.openCall) send({ delta: { tool_calls: [{ index: 0, id: "open", type: "function", function: { name: "read", arguments: '{"pa' } }] } });
		if (answer.drop) {
			// Closed at once, the connection would take what was just written with it.
			await new Promise((resolve) => setTimeout(resolve, 50));
			return response.destroy();
		}
		if (answer.hang) return;
		const calls = answer.calls ?? [];
		calls.forEach(([name, args], index) => {
			const id = `call_${requests.length}_${index}`;
			send({ delta: { tool_calls: [{ index, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] } });
		});
		send({ delta: {}, finish_reason: answer.finish ?? (calls.length > 0 ? "tool_calls" : "stop") });
		const written = Math.ceil(JSON.stringify([answer.text ?? "", answer.reasoning ?? "", calls]).length / CHARS_PER_TOKEN);
		// A test can report a long conversation without sending one.
		const prompt = answer.tokens ? answer.tokens - written : total;
		send(undefined, {
			usage: {
				prompt_tokens: prompt,
				completion_tokens: written,
				total_tokens: prompt + written,
				prompt_tokens_details: { cached_tokens: record.cached },
			},
		});
		response.end("data: [DONE]\n\n");
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	mock.url = `http://127.0.0.1:${server.address().port}/v1`;
	mock.close = () => {
		server.closeAllConnections();
		return new Promise((resolve) => server.close(resolve));
	};
	return mock;
}

function common(a, b) {
	let n = 0;
	while (n < a.length && a[n] === b[n]) n++;
	return n;
}

export function textOf(message) {
	const { content } = message ?? {};
	return typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("\n");
}

/** Whether a request asks for this extension's summary: its instruction is among the last messages. */
function isSummary(body) {
	return body.messages.some((message) => textOf(message).startsWith("This message is from the context manager"));
}

export function isStockSummary(body) {
	return textOf(body.messages[0]).includes("context summarization assistant");
}

export function summaryText(objective = "Port the parser to Rust without changing its output", more = "") {
	return [
		"## Objective",
		`- ${objective}`,
		"",
		"## Important Details",
		`- (none)${more}`,
		"",
		"## Work State",
		"### Completed",
		"- (none)",
		"",
		"### Active",
		"- The port is under way",
		"",
		"### Blocked",
		"- (none)",
		"",
		"## Next Move",
		"1. Continue",
		"",
		"## Relevant Files",
		"- (none)",
	].join("\n");
}

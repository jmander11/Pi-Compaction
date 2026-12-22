// Passes pi's requests on to one server, one at a time, and keeps what was sent and what the
// server reported. Pi knows only this address, so the server's key never reaches the model's tools.

import { createServer } from "node:http";

export async function startProxy(target, key) {
	const base = target.replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
	const proxy = { requests: [], failures: [] };
	/** A server or gateway may repeat the key in an error, which pi saves and the check prints. */
	const masked = (text) => (key ? text.replaceAll(key, "[key]") : text);
	let turn = Promise.resolve();
	const server = createServer(async (request, response) => {
		let text = "";
		for await (const part of request) text += part;
		const stop = new AbortController();
		response.on("close", () => stop.abort());
		response.on("error", () => stop.abort());
		const before = turn;
		let done;
		turn = new Promise((resolve) => {
			done = resolve;
		});
		await before;
		const record = { body: JSON.parse(text), usage: undefined, status: 0, started: Date.now() };
		proxy.requests.push(record);
		try {
			const answer = await fetch(`${base}/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
				body: text,
				signal: stop.signal,
			});
			record.status = answer.status;
			response.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "application/json" });
			const decoder = new TextDecoder();
			let rest = "";
			let whole = "";
			for await (const part of answer.body ?? []) {
				record.firstByte ??= Date.now();
				const lines = (rest + decoder.decode(part, { stream: true })).split("\n");
				rest = lines.pop() ?? "";
				const complete = masked(lines.map((line) => `${line}\n`).join(""));
				if (complete !== "") response.write(complete);
				if (!answer.ok) whole += complete;
				for (const line of lines) if (line.startsWith("data: {")) record.usage = JSON.parse(line.slice(6)).usage ?? record.usage;
			}
			rest = masked(rest + decoder.decode());
			if (!answer.ok) proxy.failures.push(`HTTP ${answer.status}: ${(whole + rest).slice(0, 200)}`);
			response.end(rest);
		} catch (error) {
			// Pi closes requests it no longer needs; that is no failure of the server.
			if (!stop.signal.aborted) proxy.failures.push(masked(`${error.message}${error.cause ? ` (${error.cause.message})` : ""}`));
			if (response.headersSent) response.destroy();
			else response.writeHead(502).end(JSON.stringify({ error: { message: "the server could not be reached" } }));
		} finally {
			record.ended = Date.now();
			done();
		}
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	proxy.url = `http://127.0.0.1:${server.address().port}/v1`;
	proxy.close = () => {
		server.closeAllConnections();
		return new Promise((resolve) => server.close(resolve));
	};
	return proxy;
}

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Pi } from "../../eval/pi-rpc.mjs";
import { startMock } from "./mock.mjs";

export const EXTENSION = fileURLToPath(new URL("../../src/index.ts", import.meta.url));
export const support = (name) => fileURLToPath(new URL(name, import.meta.url));

/** A mock server and a function that starts pi against it. Everything is stopped when the test ends. */
export async function setup(t, options = {}) {
	const root = mkdtempSync(join(process.env.PI_COMPACTION_TEST_DIR ?? tmpdir(), "pi-compaction-"));
	const mock = await startMock(options.reply);
	t.after(() => mock.close());
	const model = {
		id: "mock",
		name: "mock",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: options.window ?? 100_000,
		maxTokens: options.maxTokens ?? 16_384,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		compat: { supportsDeveloperRole: false, supportsReasoningEffort: true, maxTokensField: "max_tokens" },
	};
	const models = {
		providers: {
			test: {
				baseUrl: mock.url,
				api: "openai-completions",
				apiKey: "none",
				models: [model, { ...model, id: "other", name: "other" }],
			},
			// The mock does not answer in this format: only the requests are of interest.
			messages: { baseUrl: mock.url, api: "anthropic-messages", apiKey: "none", models: [{ ...model, compat: undefined, maxTokens: 64_000 }] },
		},
	};
	const start = (more = {}) => {
		const pi = new Pi({
			root,
			cwd: join(root, "work"),
			models,
			settings: {
				compaction: { reserveTokens: 16_384, keepRecentTokens: options.keep ?? 1 },
				retry: { enabled: false },
				...options.settings,
			},
			model: "test/mock",
			extensions: [...(options.before ?? []), EXTENSION, ...(options.after ?? [])],
			env: { PI_COMPACTION_TEST_DELAYS_MS: "10,10,10" },
			...more,
		});
		t.after(() => pi.stop());
		return pi;
	};
	return { mock, root, models, work: join(root, "work"), start };
}

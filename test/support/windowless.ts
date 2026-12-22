import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Adds a model without a known window, which pi's models file does not allow but an extension can. */
export default function windowless(pi: ExtensionAPI): void {
	pi.registerProvider("windowless", {
		baseUrl: process.env["MOCK_URL"] as string,
		apiKey: "none",
		api: "openai-completions",
		models: [
			{
				id: "mock",
				name: "mock",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 0,
				maxTokens: 16_384,
				compat: { supportsDeveloperRole: false, maxTokensField: "max_tokens" },
			},
		],
	});
}

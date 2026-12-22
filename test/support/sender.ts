import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function sender(pi: ExtensionAPI): void {
	pi.registerCommand("send-as-extension", {
		description: "Send a user message from an extension",
		handler: async () => {
			pi.sendUserMessage("Sent by an extension.");
		},
	});
	pi.registerCommand("back-to-start", {
		description: "Go back to the first reply",
		handler: async (_args, ctx) => {
			const first = ctx.sessionManager
				.getBranch()
				.find((entry) => entry.type === "message" && entry.message.role === "assistant");
			if (first) await ctx.navigateTree(first.id, { summarize: false });
		},
	});
}

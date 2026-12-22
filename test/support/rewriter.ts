import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Changes what is sent without changing the session, as other extensions may. */
export default function rewriter(pi: ExtensionAPI): void {
	pi.on("context", (event) => ({
		messages: event.messages.filter((message) => !JSON.stringify(message).includes("REMOVE-ME")),
	}));
	pi.on("before_provider_request", (event) => {
		const payload = event.payload as { messages: { role: string }[] };
		const messages = payload.messages.map((m) => JSON.parse(JSON.stringify(m).replaceAll("SECRET", "[hidden]")));
		return { ...payload, messages, extra_field: 7 };
	});
}

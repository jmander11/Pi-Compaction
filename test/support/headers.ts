import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Logs in to a gateway: a header of its own instead of pi's key. */
export default function headers(pi: ExtensionAPI): void {
	pi.on("before_provider_headers", (event) => {
		event.headers["authorization"] = "Bearer gateway-login";
	});
}

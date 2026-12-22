import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

/** Adds an entry that can be summarized but whose facts cannot be read. */
export default function broken(pi: ExtensionAPI): void {
	pi.on("session_before_compact", (event) => {
		const entry = {
			type: "custom",
			customType: "pi-compaction-origin",
			id: "broken",
			parentId: null,
			timestamp: "",
			get data(): unknown {
				throw new Error("unreadable entry");
			},
		};
		event.branchEntries.unshift(entry as SessionEntry);
	});
}

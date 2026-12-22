import { relative, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** The only command the model may run. The script behind it is ours, and the model cannot change it. */
const COMMAND = "node checks/check.mjs";

/** Keeps the model of a live check inside its throwaway directory: file tools only there, and one command. */
export default function guard(pi: ExtensionAPI): void {
	pi.on("tool_call", (event, ctx) => {
		const input = event.input as { command?: unknown; path?: unknown };
		if (event.toolName === "bash") {
			const command = String(input.command).replace(`cd ${ctx.cwd} && `, "").replace(/\s*2>&1\s*$/, "").trim();
			if (command !== COMMAND) return { block: true, reason: `Only this command may be run here: ${COMMAND}` };
			input.command = COMMAND;
			return undefined;
		}
		if (!["read", "edit", "write"].includes(event.toolName)) return { block: true, reason: "This tool is off." };
		const path = relative(ctx.cwd, resolve(ctx.cwd, String(input.path).replace(/^@/, "")));
		const outside = path === "" || path.startsWith("..") || path.startsWith("/") || path.startsWith("~");
		if (outside) return { block: true, reason: "Only files in the working directory may be used." };
		if (event.toolName !== "read" && path.startsWith("checks")) {
			return { block: true, reason: "Files under checks/ may not be changed." };
		}
		return undefined;
	});
}

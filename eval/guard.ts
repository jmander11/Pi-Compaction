import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** The only command the model of a live check may run, and the script behind it. */
const COMMAND = "node checks/check.mjs";
const SCRIPT_PATH = "checks/check.mjs";
export const SCRIPT = `import { readFileSync } from "node:fs";
if (/^LOCK_RETRIES = [1-9]/m.test(readFileSync("src/settings.txt", "utf8"))) console.log("all checks passed");
else {
	console.log("FAIL E-LOCK-HELD: the lock file was still held by the previous run");
	process.exitCode = 1;
}
`;

/** Keeps the model of a live check inside its throwaway directory: file tools only there, and one command. */
export default function guard(pi: ExtensionAPI): void {
	pi.on("tool_call", (event, ctx) => {
		const input = event.input as { command?: unknown; path?: unknown };
		const work = realpathSync(ctx.cwd);
		if (event.toolName === "bash") {
			const written = String(input.command).trim();
			const prefix = `cd ${ctx.cwd} && `;
			const rest = written.startsWith(prefix) ? written.slice(prefix.length) : written;
			if (rest !== COMMAND && rest !== `${COMMAND} 2>&1`) return { block: true, reason: `Only this command may be run here: ${COMMAND}` };
			const script = join(work, SCRIPT_PATH);
			const own = realpathSync(script) === script && readFileSync(script, "utf8") === SCRIPT;
			if (!own) return { block: true, reason: "The check script was changed and is not run." };
			// What runs is always this text and never the model's.
			for (const name of Object.keys(input)) delete (input as Record<string, unknown>)[name];
			input.command = `cd '${work.replaceAll("'", "'\\''")}' && ${COMMAND}`;
			return undefined;
		}
		if (!["read", "edit", "write"].includes(event.toolName)) return { block: true, reason: "This tool is off." };
		const path = String(input.path);
		// Pi also opens file:// addresses and expands "~"; neither is a name inside the working directory.
		const inside = /^@?(file:|~)/i.test(path) ? "" : relative(work, real(resolve(work, path.replace(/^@/, ""))));
		if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
			return { block: true, reason: "Only files in the working directory may be used." };
		}
		if (event.toolName !== "read" && inside.split("/")[0]?.toLowerCase() === "checks") {
			return { block: true, reason: "Files under checks/ may not be changed." };
		}
		return undefined;
	});
}

/** A path with every symbolic link followed; the part that does not exist yet is kept as it is. */
function real(path: string): string {
	try {
		return realpathSync(path);
	} catch (error) {
		// Only a missing name may be created. A link to nowhere is missing too, but would be followed.
		const parent = dirname(path);
		if ((error as { code?: string }).code !== "ENOENT" || parent === path || isLink(path)) return "/";
		return join(real(parent), basename(path));
	}
}

function isLink(path: string): boolean {
	return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

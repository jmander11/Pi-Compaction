// Runs pi's interactive mode in a pseudo-terminal made by util-linux's `script`.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { piPackage } from "../../eval/pi-rpc.mjs";

const quoted = (text) => `'${text.replaceAll("'", "'\\''")}'`;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class Tui {
	constructor({ root, models, settings, model, extensions, session }) {
		const dirs = { agent: join(root, "agent"), home: join(root, "home"), work: join(root, "work") };
		for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
		writeFileSync(join(dirs.agent, "models.json"), JSON.stringify(models));
		writeFileSync(join(dirs.agent, "settings.json"), JSON.stringify(settings));
		const args = [
			...[process.execPath, join(piPackage(), "dist/bundle/cli.js"), "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates"],
			...["--no-context-files", "--no-approve", "--session-dir", join(root, "sessions"), "--model", model, "--thinking", "off", "--tools", "bash"],
			...(session ? ["--session", session] : []),
			...extensions.flatMap((path) => ["--extension", path]),
		];
		const { PATH, LANG, TZ } = process.env;
		this.output = "";
		this.child = spawn("script", ["-qfec", `stty rows 40 cols 110; exec ${args.map(quoted).join(" ")}`, "/dev/null"], {
			cwd: dirs.work,
			env: { PATH, LANG, TZ, TERM: "xterm-256color", SHELL: "/bin/sh", HOME: dirs.home, PI_CODING_AGENT_DIR: dirs.agent, PI_OFFLINE: "1" },
			stdio: ["pipe", "pipe", "inherit"],
		});
		this.child.stdout.setEncoding("utf8").on("data", (data) => {
			this.output += data;
		});
		this.exited = new Promise((resolve) => this.child.once("exit", resolve));
	}

	/** What was drawn since `from`, without colours and cursor movements. */
	text(from = 0) {
		return this.output.slice(from).replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[[(][0-9;?<>=]*[ -/]*[@-~]|\x1b[=>_][^\x1b]*/g, " ");
	}

	/** Waits until `pattern` was drawn after `from`. */
	async see(pattern, from = 0) {
		for (let i = 0; i < 400; i++) {
			if (pattern.test(this.text(from))) return;
			await pause(50);
		}
		throw new Error(`${pattern} was not drawn; the end of the output is:\n${this.text(from).slice(-3_000)}`);
	}

	/** Types text as a user does; returns where the output stood before. */
	async type(text) {
		const from = this.output.length;
		this.child.stdin.write(text);
		await pause(300);
		return from;
	}

	async stop() {
		this.child.kill("SIGTERM");
		const timer = setTimeout(() => this.child.kill("SIGKILL"), 3_000);
		await this.exited;
		clearTimeout(timer);
	}
}

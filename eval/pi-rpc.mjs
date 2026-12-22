// Runs pi in RPC mode with its own agent directory, home and working directory. Used by the tests
// and by the quality comparison. Nothing under the user's ~/.pi is written.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The `pi-coding-agent` package to run: `PI_PACKAGE`, or the version pi's installer made current. */
export function piPackage() {
	if (process.env.PI_PACKAGE) return process.env.PI_PACKAGE;
	const install = join(homedir(), ".pi/agent/install");
	const version = readFileSync(join(install, "current-version"), "utf8").trim();
	const path = join(install, "releases", version, "node_modules/@earendil-works/pi-coding-agent");
	if (!existsSync(path)) throw new Error(`pi was not found at ${path}; set PI_PACKAGE`);
	return path;
}

/** The entries of a session file, in file order, without its header. */
export function sessionEntries(file) {
	return readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => JSON.parse(line))
		.filter((entry) => entry.type !== "session");
}

export class Pi {
	/**
	 * @param {{ root: string, cwd: string, models: object, settings?: object, model: string, thinking?: string,
	 *   extensions?: string[], session?: string, tools?: string, env?: Record<string, string> }} options
	 */
	constructor(options) {
		const agentDir = join(options.root, "agent");
		const home = join(options.root, "home");
		for (const dir of [agentDir, home, options.cwd]) mkdirSync(dir, { recursive: true });
		writeFileSync(join(agentDir, "models.json"), JSON.stringify(options.models));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify(options.settings ?? {}));
		const args = [
			join(piPackage(), "dist/bundle/cli.js"),
			...["--mode", "rpc", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files"],
			...["--no-approve", "--session-dir", join(options.root, "sessions"), "--model", options.model],
			...["--thinking", options.thinking ?? "off"],
			...(options.tools ? ["--tools", options.tools] : []),
			...(options.session ? ["--session", options.session] : []),
			...(options.extensions ?? []).flatMap((path) => ["--extension", path]),
		];
		this.events = [];
		this.stderr = "";
		this.waiting = new Map();
		this.watchers = new Set();
		this.nextId = 1;
		const { PATH, LANG, TZ } = process.env;
		this.child = spawn(process.execPath, args, {
			cwd: options.cwd,
			env: { PATH, LANG, TZ, HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", ...options.env },
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.exited = new Promise((resolve) => this.child.once("exit", resolve));
		this.exited.then(() => {
			for (const { reject } of this.waiting.values()) reject(new Error(`pi exited: ${this.stderr.slice(-2000)}`));
			for (const watcher of this.watchers) watcher();
		});
		this.child.stderr.on("data", (data) => {
			this.stderr += data;
		});
		let buffer = "";
		this.child.stdout.setEncoding("utf8").on("data", (data) => {
			buffer += data;
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) if (line.trim() !== "") this.#receive(JSON.parse(line));
		});
	}

	#receive(event) {
		if (event.type === "response" && this.waiting.has(event.id)) {
			const { resolve, reject } = this.waiting.get(event.id);
			this.waiting.delete(event.id);
			if (event.success) resolve(event.data);
			else reject(new Error(event.error));
			return;
		}
		// Long runs produce many partial messages; none is needed.
		if (event.type !== "message_update") this.events.push(event);
		for (const watcher of this.watchers) watcher();
	}

	send(command) {
		const id = String(this.nextId++);
		return new Promise((resolve, reject) => {
			this.waiting.set(id, { resolve, reject });
			this.child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
		});
	}

	/** Resolves with the first event from index `from` on that `match` accepts. */
	waitFor(match, { from = 0, timeoutMs = 30_000, what = "an event" } = {}) {
		return new Promise((resolve, reject) => {
			const finish = (act, value) => {
				clearTimeout(timer);
				this.watchers.delete(check);
				act(value);
			};
			const check = () => {
				const found = this.events.slice(from).find(match);
				if (found) finish(resolve, found);
				else if (this.child.exitCode !== null) finish(reject, new Error(`pi exited: ${this.stderr.slice(-2000)}`));
			};
			const timer = setTimeout(() => {
				const seen = this.events.slice(from).map((event) => event.type);
				finish(reject, new Error(`timed out waiting for ${what}; saw ${seen.join(", ")}\n${this.stderr.slice(-2000)}`));
			}, timeoutMs);
			this.watchers.add(check);
			check();
		});
	}

	/** Sends a prompt and waits until pi has nothing left to do. */
	async prompt(message, options) {
		const from = this.events.length;
		await this.send({ type: "prompt", message });
		await this.waitFor((event) => event.type === "agent_settled", { from, what: "the run to end", ...options });
	}

	async sessionFile() {
		return (await this.send({ type: "get_state" })).sessionFile;
	}

	async stop() {
		this.child.stdin.end();
		const timer = setTimeout(() => this.child.kill("SIGKILL"), 5_000);
		await this.exited;
		clearTimeout(timer);
	}
}

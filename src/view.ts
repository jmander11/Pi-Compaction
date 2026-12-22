// Shows the summaries of the session in a window above the chat, also while the model is working.

import { type ExtensionAPI, type ExtensionContext, getMarkdownTheme, type SessionEntry, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type KeybindingsManager, Markdown, matchesKey, truncateToWidth, type TUI, visibleWidth } from "@earendil-works/pi-tui";

export const COMMAND = "summary";
export const SHORTCUT = "alt+s";
/** Share of the terminal's height that the window takes. */
const HEIGHT = 0.85;
/** Lines around the text: two borders, the title and the keys. */
const FRAME_LINES = 4;

export interface SavedSummary {
	readonly text: string;
	readonly timestamp: string;
	readonly tokensBefore: number;
}

/** The summaries of the active branch, oldest first, also those pi wrote itself. */
export function summariesOf(branch: readonly SessionEntry[]): SavedSummary[] {
	return branch.flatMap((entry) =>
		entry.type === "compaction" ? [{ text: entry.summary, timestamp: entry.timestamp, tokensBefore: entry.tokensBefore }] : [],
	);
}

/**
 * Adds the command and the shortcut. Both only read the session: nothing is sent to the model or
 * written to the session, and neither waits for the running turn nor makes it wait.
 */
export function registerView(pi: ExtensionAPI): void {
	let open = false;
	const show = (ctx: ExtensionContext): void => {
		if (ctx.mode !== "tui") return ctx.ui.notify(`/${COMMAND} needs pi's interactive mode.`, "error");
		const summaries = summariesOf(ctx.sessionManager.getBranch());
		if (summaries.length === 0) return ctx.ui.notify("This conversation has not been compacted yet.", "info");
		if (open) return;
		open = true;
		// Not awaited: pi would treat the command as running until the window is closed.
		ctx.ui
			.custom<void>((tui, theme, keybindings, done) => new SummaryView(summaries, tui, theme, keybindings, done), {
				overlay: true,
				overlayOptions: { anchor: "center", width: "90%", maxHeight: `${HEIGHT * 100}%` },
			})
			.catch((error: unknown) => {
				try {
					ctx.ui.notify(`The summary cannot be shown: ${error instanceof Error ? error.message : error}`, "error");
				} catch {
					// The session was changed meanwhile, and its window is gone with it.
				}
			})
			.finally(() => {
				open = false;
			});
	};
	pi.registerCommand(COMMAND, {
		description: "Show the summaries of this conversation, also while the model is working",
		handler: async (_args, ctx) => show(ctx),
	});
	pi.registerShortcut(SHORTCUT, { description: "Show the summaries of this conversation", handler: async (ctx) => show(ctx) });
}

class SummaryView implements Component {
	private readonly summaries: readonly SavedSummary[];
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly done: () => void;
	private shown: number;
	private top = 0;
	/** The text's height at the last rendering, and how many lines of it fit. */
	private height = 0;
	private visible = 1;
	private body: Markdown;

	constructor(summaries: readonly SavedSummary[], tui: TUI, theme: Theme, keybindings: KeybindingsManager, done: () => void) {
		this.summaries = summaries;
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.done = done;
		this.shown = summaries.length - 1;
		this.body = this.bodyOf(this.shown);
	}

	render(width: number): string[] {
		const inner = Math.max(1, width - 4);
		const lines = this.body.render(inner);
		this.height = lines.length;
		this.visible = Math.max(1, Math.floor(this.tui.terminal.rows * HEIGHT) - FRAME_LINES);
		this.top = Math.max(0, Math.min(this.top, this.height - this.visible));
		const page = lines.slice(this.top, this.top + this.visible);
		const { timestamp, tokensBefore } = this.summaries[this.shown] as SavedSummary;
		const last = this.top + page.length;
		const title = `Summary ${this.shown + 1} of ${this.summaries.length}, ${new Date(timestamp).toLocaleString()}, from ${tokensBefore.toLocaleString("en")} tokens`;
		const keys = `lines ${this.top + 1}-${last} of ${this.height}  up/down, page up/down, home/end: scroll${this.summaries.length > 1 ? "  left/right: older/newer" : ""}  esc: close`;
		const border = (text: string) => this.theme.fg("border", text);
		const row = (text: string) => {
			const cut = truncateToWidth(text, inner);
			return `${border("│")} ${cut}${" ".repeat(Math.max(0, inner - visibleWidth(cut)))} ${border("│")}`;
		};
		const rule = "─".repeat(Math.max(0, width - 2));
		return [
			border(`╭${rule}╮`),
			row(this.theme.fg("accent", title)),
			...page.map(row),
			row(this.theme.fg("dim", keys)),
			border(`╰${rule}╯`),
		];
	}

	handleInput(data: string): void {
		const { keybindings } = this;
		if (keybindings.matches(data, "tui.select.cancel") || matchesKey(data, "q") || matchesKey(data, SHORTCUT)) return this.done();
		if (keybindings.matches(data, "tui.select.up")) this.top -= 1;
		else if (keybindings.matches(data, "tui.select.down")) this.top += 1;
		else if (keybindings.matches(data, "tui.select.pageUp")) this.top -= this.visible;
		else if (keybindings.matches(data, "tui.select.pageDown") || matchesKey(data, "space")) this.top += this.visible;
		else if (matchesKey(data, "home")) this.top = 0;
		else if (matchesKey(data, "end")) this.top = this.height;
		else if (matchesKey(data, "left")) this.turnTo(this.shown - 1);
		else if (matchesKey(data, "right")) this.turnTo(this.shown + 1);
		else return;
		this.tui.requestRender();
	}

	invalidate(): void {
		this.body.invalidate();
	}

	private turnTo(index: number): void {
		if (index < 0 || index >= this.summaries.length) return;
		this.shown = index;
		this.top = 0;
		this.body = this.bodyOf(index);
	}

	private bodyOf(index: number): Markdown {
		return new Markdown((this.summaries[index] as SavedSummary).text, 0, 0, getMarkdownTheme());
	}
}

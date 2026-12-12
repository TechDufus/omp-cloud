/**
 * `/cloud help`: a centered modal reference sheet modeled on omp's `/hotkeys` (`HotkeysSheet`), grouping commands into
 * sections with structured two-column tables (`Command` as code spans, `Action` as prose) and a Close button.
 */

import { nativeRendering, signal, type KeyEvent } from "@oh-my-pi/pi-tui";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { verbHelp, type Verb } from "./commands";
import { actionButton, canvas, col, node, row, span, text, type UiNode } from "./ui";

export interface HelpRow {
	readonly verb: Verb;
	readonly usage: string;
}

export interface HelpGroup {
	readonly title: string;
	readonly rows: readonly HelpRow[];
}

/** Every `/cloud` command grouped for the help sheet and table notice. */
export const HELP_GROUPS: readonly HelpGroup[] = [
	{
		title: "Threads",
		rows: [
			{ verb: "new", usage: "/cloud [new] <task>" },
			{ verb: "list", usage: "/cloud list" },
			{ verb: "show", usage: "/cloud show <id>" },
			{ verb: "watch", usage: "/cloud watch <id>" },
			{ verb: "unwatch", usage: "/cloud unwatch" },
			{ verb: "send", usage: "/cloud send <id> <message>" },
			{ verb: "answer", usage: "/cloud answer <id> [text]" },
			{ verb: "stop", usage: "/cloud stop <id>" },
			{ verb: "pull", usage: "/cloud pull <id> [--into <dir>]" },
			{ verb: "preview", usage: "/cloud preview <id> <port>" },
			{ verb: "resume", usage: "/cloud resume <id>" },
			{ verb: "delete", usage: "/cloud delete <id>" },
		],
	},
	{
		title: "Cloud & account",
		rows: [
			{ verb: "status", usage: "/cloud status" },
			{ verb: "dashboard", usage: "/cloud dashboard" },
			{ verb: "login", usage: "/cloud login [<provider>]" },
			{ verb: "use", usage: "/cloud use [cloud] [--default]" },
			{ verb: "update", usage: "/cloud update" },
		],
	},
	{
		title: "Pairing & devices",
		rows: [
			{ verb: "pair", usage: "/cloud pair" },
			{ verb: "connect", usage: "/cloud connect [<code|host>]" },
			{ verb: "devices", usage: "/cloud devices [revoke|access]" },
			{ verb: "disconnect", usage: "/cloud disconnect [--force]" },
			{ verb: "help", usage: "/cloud help" },
		],
	},
];

const OVERLAY_FRAME_ROWS = 2;

export interface HelpSheetDeps {
	done(): void;
	screen?: { rows(): number; theme: Theme };
}

/** Native modal help sheet matching omp's `HotkeysSheet`. */
export class HelpSheet {
	readonly #d: HelpSheetDeps;
	#scroll = 0;
	#maxScroll = 0;
	#closed = false;
	readonly #revision = signal(0);
	readonly view: UiNode;

	constructor(deps: HelpSheetDeps) {
		this.#d = deps;
		this.view = node(
			"overlay",
			{ role: "omp.overlay.cloudHelp", size: "lg", anchor: "center", modal: true, head: "☁ /cloud commands" },
			() => {
				this.#revision();
				return this.#render();
			},
			undefined,
			{
				onKey: key => this.#onKey(key),
				onAction: act => {
					if (act === "close") this.#close();
				},
			},
		);
	}

	#close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#d.done();
	}

	#move(delta: number): void {
		const next = Math.max(0, Math.min(this.#maxScroll, this.#scroll + delta));
		if (next === this.#scroll) return;
		this.#scroll = next;
		this.#revision.update(n => n + 1);
	}

	#onKey(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		if (key.id === "escape" || key.id === "q" || key.id === "ctrl+c" || key.id === "enter") {
			this.#close();
			return true;
		}
		if (key.id === "down" || key.id === "j") {
			this.#move(1);
			return true;
		}
		if (key.id === "up" || key.id === "k") {
			this.#move(-1);
			return true;
		}
		if (key.id === "pagedown") {
			this.#move(8);
			return true;
		}
		if (key.id === "pageup") {
			this.#move(-8);
			return true;
		}
		return false;
	}

	#sections(): UiNode[] {
		const intro = text(
			[
				span("/cloud", "code"),
				span(" with no arguments opens the hub; ", "muted"),
				span("<id>", "code"),
				span(" is a thread's id, its last 6 characters, its job id, or a word its name starts with.", "muted"),
			],
			{ wrap: "word" },
			"intro",
		);
		const groups = HELP_GROUPS.map((group, index) =>
			node(
				"section",
				{ head: group.title, role: "omp.hotkeys.group" },
				[
					node(
						"table",
						{
							role: "omp.hotkeys.table",
							cols: [
								{ id: "command", head: "Command" },
								{ id: "action", head: "Action", grow: 1 },
							],
							rows: group.rows.map(r => ({
								id: r.verb,
								cells: {
									command: [span(r.usage, "code")],
									action: verbHelp(r.verb),
								},
							})),
						},
						undefined,
						"table",
					),
				],
				`g${index}`,
			),
		);
		return [intro, ...groups];
	}

	#render(): UiNode {
		const sections = this.#sections();
		const actions = row([node("spacer", { grow: 1 }, undefined, "spacer"), actionButton({ id: "close", label: "Close", keys: ["escape"], title: "Close  esc" })], { role: "omp.actions", gap: "sm", align: "center" }, "actions");
		const screen = this.#d.screen;
		if (!screen || nativeRendering()) return col([...sections, actions], { role: "omp.cloud.help", gap: "md" });
		const body = col(sections, { gap: "md" }, "body");
		const whole = col([body, actions], { role: "omp.cloud.help", gap: "md" });
		const fitted = canvas(width => {
			const drawn = renderBlock(body, width, { theme: screen.theme }).rows;
			const totalRows = renderBlock(whole, width, { theme: screen.theme }).rows.length + OVERLAY_FRAME_ROWS;
			const over = totalRows - screen.rows();
			if (over <= 0) {
				this.#maxScroll = 0;
				this.#scroll = 0;
				return drawn;
			}
			const viewport = Math.max(1, drawn.length - over - 1);
			this.#maxScroll = Math.max(0, drawn.length - viewport);
			const offset = Math.min(this.#scroll, this.#maxScroll);
			return [...drawn.slice(offset, offset + viewport), screen.theme.fg("dim", `↑/↓ scroll (${offset + 1}-${Math.min(drawn.length, offset + viewport)} of ${drawn.length})`)];
		}, "body");
		return col([fitted, actions], { role: "omp.cloud.help", gap: "md" });
	}
}

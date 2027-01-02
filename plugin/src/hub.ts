/**
 * The `/cloud` hub: an overlay listing what the cloud can run and the user's threads, with the
 * selected thread's latest reply, pending question and live events. Keys act on the selected
 * thread; the overlay closes with the action and the command runs it, then reopens the hub.
 *
 * The thread list is polled (the API has no list stream); the selected thread's events arrive over
 * its event stream, and its lifecycle events refetch the list and the thread at once.
 */

import { nativeRendering, signal, type KeyEvent } from "@oh-my-pi/pi-tui";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { fullAccess } from "./access";
import { agentNode, threadAgentView } from "./agent-node";
import { AGENT_IDS, COUNT_BADGES, hoverRows, inventoryThread, patternProviders } from "./cards";
import { cloudJobId } from "./cloud-job";
import { shortName } from "./commands";
import { eventLines, lineLabel } from "./event-lines";
import { follow, LIFECYCLE_KINDS, type EventSource, type Follower, type FollowOptions } from "./events";
import { clip, firstLines, formatAge, threadHeading, threadTag } from "./format";
import type { Inbox } from "./inbox";
import { loginHint } from "./login";
import { repoLabel } from "./repo-key";
import type { ThreadDetail, ThreadEvent, ThreadSummary, Whoami } from "./types";
import { actionButton, canvas, col, item, kbd, list, md, node, row, span, text, type UiNode } from "./ui";

export type HubAction = "send" | "answer" | "open" | "stop" | "pull" | "resume" | "delete" | "update";

export interface HubResult {
	action: HubAction;
	thread: string;
	/** The thread as notifications name it: its name (else title) and its id. */
	label: string;
}

export interface HubApi {
	whoami(): Promise<Whoami>;
	listThreads(): Promise<ThreadSummary[]>;
	thread(id: string): Promise<ThreadDetail>;
	events: EventSource;
}

export interface HubDeps {
	api: HubApi;
	done(result: HubResult | undefined): void;
	/** The host of the server when this machine is a paired device; where a threads-only device sends its user to log the server in. Undefined on the owner token. */
	serverHost?: string;
	now?(): number;
	pollMs?: number;
	followOptions?: FollowOptions;
	/** What the user's own threads reported while they worked elsewhere; opening a thread's detail reads it. */
	inbox: Pick<Inbox, "unread" | "unreadFor" | "read" | "keepOnly">;
	/**
	 * The screen in a plain terminal, where an overlay taller than the screen loses its foot (the key row): its height in
	 * rows (reactive) and the theme the hub measures itself with. Absent (tests, Tern, which scrolls a sheet itself), the
	 * hub is never cut.
	 */
	screen?: { rows(): number; theme: Theme };
}

/** Rows of the thread list shown at once. */
const LIST_ROWS = 10;
const REFRESH_WHOAMI_EVERY = 5;
const KEEP_EVENTS = 12;
/** The hub's own column. */
const HUB_PROPS = { role: "omp.cloud.hub", gap: "md" } as const;
/** Rows an overlay takes beyond its body in a plain terminal: its top and bottom border. */
const OVERLAY_FRAME_ROWS = 2;
/** A thread's stream that stays down this long shows its error in the hub, which keeps retrying. */
const HUB_STALE_MS = 15_000;
const KEY_ACTIONS: [string, HubAction][] = [
	["s", "send"],
	["a", "answer"],
	["x", "stop"],
	["p", "pull"],
	["r", "resume"],
	["d", "delete"],
	["o", "open"],
];

/** The thread actions as buttons, in the order of the key hints. */
const HUB_BUTTONS: { act: HubAction; label: string; key: string; tone?: "accent" | "error" }[] = [
	{ act: "open", label: "Open", key: "o", tone: "accent" },
	{ act: "send", label: "Send", key: "s" },
	{ act: "answer", label: "Answer", key: "a" },
	{ act: "pull", label: "Pull", key: "p" },
	{ act: "resume", label: "Resume", key: "r" },
	{ act: "stop", label: "Stop", key: "x", tone: "error" },
	{ act: "delete", label: "Delete", key: "d", tone: "error" },
];

const HUB_ACTIONS: readonly string[] = [...HUB_BUTTONS.map(b => b.act), "update"];

function isHubAction(act: string): act is HubAction {
	return HUB_ACTIONS.includes(act);
}

/** How a thread reads in the list: waiting for the user, failed, working, parked, done. */
function threadTone(t: ThreadSummary): "warning" | "error" | "pending" | "muted" | "success" | "neutral" {
	if (t.question || t.phase === "waiting") return "warning";
	if (t.phase === "failed" || t.latest?.state === "failed") return "error";
	if (t.phase === "starting" || t.phase === "working") return "pending";
	if (t.archivedAt) return "muted";
	return t.latest?.state === "done" ? "success" : "neutral";
}

/** One thread of the list: heading, a facts line, its phase in the tone of its state and how long ago it was active. */
function threadItem(t: ThreadSummary, unread: number, now: number): UiNode {
	const tone = threadTone(t);
	const heading = threadHeading(t, 80) || shortName(t.id);
	const phase = t.archivedAt ? "archived" : t.question ? "question" : t.phase;
	const diff = t.result ? `+${t.result.insertions}/−${t.result.deletions}` : "";
	const facts = [shortName(t.id), `t${t.turns}`, t.latest?.state ?? "", diff].filter(f => f !== "").join(" · ");
	return item(t.id, {
		label: [span(heading, "strong"), ...(unread > 0 ? [span(`  ${unread} new`, "accent")] : [])],
		detail: [span(facts, "muted")],
		value: [span(phase, tone === "muted" ? "dim" : tone), span(` · ${formatAge(t.lastActivityAt || t.createdAt, now)}`, "muted")],
		icon: "agent",
		tone,
		title: `${heading}\n${phase} · ${t.id}`,
		aria: `${heading}, ${phase}`,
	});
}

/** One key of the hub as a button: clicking it runs what the key runs. */
function button(act: string, label: string, key: string, tone?: "accent" | "error"): UiNode {
	return actionButton({ id: act, label, keys: [key], title: `${label}  ${key}`, ...(tone ? { tone } : {}) });
}

/** The hub overlay: `view` is what `ctx.ui.custom` shows. `start` begins polling; `dispose` stops it (closing the hub does). */
export class HubComponent {
	readonly #d: HubDeps;
	#who: Whoami | undefined;
	#threads: ThreadSummary[] = [];
	#sel = 0;
	#detail: ThreadDetail | undefined;
	#events: ThreadEvent[] = [];
	#followed: { id: string; follower: Follower } | undefined;
	#error = "";
	#loaded = false;
	#running: Promise<void> | undefined;
	#again = false;
	#ticks = 0;
	#timer: Timer | undefined;
	#closed = false;
	/** Bumped whenever what the hub draws changes: the view's one region rebuilds then. */
	readonly #revision = signal(0);
	/** The cloud's summary, the threads as selectable items, the selected thread as an agent row with its detail, and the actions, in a sheet headed `☁ omp-cloud`. */
	readonly view: UiNode;

	constructor(deps: HubDeps) {
		this.#d = deps;
		this.view = node(
			"overlay",
			{ role: "omp.overlay.cloud", size: "lg", anchor: "center", modal: true, head: "☁ omp-cloud" },
			() => {
				this.#revision();
				return this.#hub();
			},
			undefined,
			{
				onKey: key => this.#onKey(key),
				onSelect: id => this.#pick(id, false),
				onActivate: id => this.#pick(id, true),
				onAction: act => {
					if (act === "close") this.#close(undefined);
					else if (isHubAction(act)) this.#run(act);
				},
			},
		);
	}

	/** Loads once, then polls every `pollMs` (3 s). */
	start(): void {
		void this.refresh();
		this.#timer = setInterval(() => void this.refresh(), this.#d.pollMs ?? 3000);
	}

	dispose(): void {
		this.#closed = true;
		clearInterval(this.#timer);
		this.#timer = undefined;
		this.#followed?.follower.stop();
		this.#followed = undefined;
	}

	get selected(): ThreadSummary | undefined {
		return this.#threads[this.#sel];
	}

	/**
	 * Refreshes the cloud summary (every few polls), the threads and the selected thread's detail.
	 * A call while one is running makes it run once more afterwards, so a selection change is never dropped.
	 */
	refresh(): Promise<void> {
		if (this.#closed) return Promise.resolve();
		if (this.#running) {
			this.#again = true;
			return this.#running;
		}
		this.#running = (async () => {
			do {
				this.#again = false;
				await this.#load();
			} while (this.#again && !this.#closed);
		})().finally(() => {
			this.#running = undefined;
		});
		return this.#running;
	}

	/** Follows the selected thread's event stream; the previous thread's stream stops. */
	#followSelected(): void {
		const id = this.selected?.id;
		if (this.#followed?.id === id) return;
		this.#followed?.follower.stop();
		this.#followed = undefined;
		if (!id || this.#closed) return;
		const fail = (e: unknown): void => {
			this.#error = e instanceof Error ? e.message : String(e);
			this.#changed();
		};
		const follower = follow(
			this.#d.api.events,
			id,
			{
				onEvent: e => {
					if (this.selected?.id !== id) return;
					this.#events = [...this.#events, e].slice(-KEEP_EVENTS);
					this.#changed();
					if (LIFECYCLE_KINDS.has(e.kind)) void this.refresh();
				},
				onGiveUp: fail,
				onStale: fail,
			},
			{ staleAfterMs: HUB_STALE_MS, ...this.#d.followOptions },
		);
		this.#followed = { id, follower };
	}

	async #load(): Promise<void> {
		try {
			const { api } = this.#d;
			if (this.#ticks++ % REFRESH_WHOAMI_EVERY === 0) this.#who = await api.whoami();
			const prev = this.selected?.id;
			this.#threads = await api.listThreads();
			// Threads the service no longer has can never be read: their entries go.
			this.#d.inbox.keepOnly(this.#threads.map(t => t.id));
			const keep = prev ? this.#threads.findIndex(t => t.id === prev) : -1;
			this.#sel = keep >= 0 ? keep : Math.min(this.#sel, Math.max(0, this.#threads.length - 1));
			const t = this.selected;
			if (t) {
				const detail = await api.thread(t.id);
				if (this.selected?.id === t.id) {
					this.#detail = detail;
					// The thread's detail is on screen: what it reported is read.
					this.#d.inbox.read(t.id);
				}
			} else {
				this.#detail = undefined;
				this.#events = [];
			}
			this.#followSelected();
			this.#error = "";
		} catch (e) {
			this.#error = e instanceof Error ? e.message : String(e);
		} finally {
			this.#loaded = true;
			if (!this.#closed) this.#changed();
		}
	}

	/** The overlay's keys; a key it has no use for goes on to the host. */
	#onKey(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		const { id } = key;
		if (id === "escape" || id === "q" || id === "ctrl+c") {
			this.#close(undefined);
			return true;
		}
		if (id === "up" || id === "k") {
			this.#move(-1);
			return true;
		}
		if (id === "down" || id === "j") {
			this.#move(1);
			return true;
		}
		if (id === "return" || id === "enter") {
			if (this.selected !== undefined) this.#run("open");
			return true;
		}
		if (id === "u" && this.#updateReady() !== undefined) {
			this.#run("update");
			return true;
		}
		if (this.selected === undefined) return false;
		const action = KEY_ACTIONS.find(([k]) => k === id)?.[1];
		if (action === undefined) return false;
		this.#run(action);
		return true;
	}

	/** The version waiting for a connection with full access to install it, as the last `whoami` says; undefined without full access, for a service that reports no update, or nothing ready. */
	#updateReady(): string | undefined {
		const who = this.#who;
		return who && fullAccess(who) && who.update?.state === "ready" && who.update.available !== null ? who.update.available : undefined;
	}

	#move(delta: number): void {
		this.#select(Math.max(0, Math.min(this.#threads.length - 1, this.#sel + delta)));
	}

	/** Selects the thread at `index`: its detail and event stream replace the previous thread's. */
	#select(index: number): void {
		if (index === this.#sel || index < 0 || index >= this.#threads.length) return;
		this.#sel = index;
		this.#detail = undefined;
		this.#events = [];
		this.#followSelected();
		this.#changed();
		void this.refresh();
	}

	/** A click on a thread selects it; a double click opens it. A thread the hub does not list is ignored. */
	#pick(id: string, open: boolean): void {
		const index = this.#threads.findIndex(t => t.id === id);
		if (index < 0) return;
		this.#select(index);
		if (open) this.#run("open");
	}

	/** Closes the hub with the action on the selected thread (`update` needs none); what a key and its button both run. */
	#run(action: HubAction): void {
		if (action === "update") {
			if (this.#updateReady() !== undefined) this.#close({ action: "update", thread: "", label: "" });
			return;
		}
		const t = this.selected;
		if (t) this.#close({ action, thread: t.id, label: threadTag(t) });
	}

	/** Ends polling and following, then hands the result to the host. */
	#close(result: HubResult | undefined): void {
		this.dispose();
		this.#d.done(result);
	}

	/** What the view draws changed. */
	#changed(): void {
		this.#revision.update(n => n + 1);
	}

	#hub(): UiNode {
		const now = this.#d.now?.() ?? Date.now();
		const who = this.#who;
		const t = this.selected;
		const unread = this.#d.inbox.unread;
		const update = this.#updateReady();
		const rows: UiNode[] = [
			row(
				[
					text([span(who ? who.user : "…", "muted")], { wrap: "none" }),
					...(unread > 0 ? [node("badge", { text: `${unread} unread`, tone: "accent" })] : []),
					...(update ? [node("badge", { text: `update ${update} ready`, tone: "warning", title: "Press u to restart the service and install it" })] : []),
					...(who ? COUNT_BADGES.filter(b => who.threads[b.phase] > 0).map(b => node("badge", { text: `${who.threads[b.phase]} ${b.phase}`, tone: b.tone })) : []),
				],
				{ gap: "sm", align: "center", wrap: true, role: "omp.cloud.hub.head" },
			),
		];
		if (who) {
			const providers = patternProviders(who.modelPatterns);
			const facts = [
				{ k: "runs", v: providers.length > 0 ? providers.join(", ") : `no providers · ${loginHint("<provider>", this.#d.serverHost, fullAccess(who))}` },
				{ k: "model", v: `threads run their session's model (fallback ${who.defaultModel || "none"})` },
				{ k: "omp", v: who.ompVersion || "?" },
				{ k: "VMs", v: `${who.vms.running} running · ${who.vms.paused} paused` },
			];
			rows.push(node("kv", { items: facts, layout: "inline" }));
		}
		if (this.#error) rows.push(text([span(`! ${clip(this.#error, 200)}`, "error")], { wrap: "word", role: "omp.cloud.error" }));
		if (!this.#loaded) rows.push(text([span("loading…", "muted")], { wrap: "none" }));
		rows.push(
			list(
				this.#threads.map(x => threadItem(x, this.#d.inbox.unreadFor(x.id), now)),
				{ selected: t?.id ?? null, empty: "no threads — hand off work with /cloud <task>", max: { lines: LIST_ROWS }, actions: { click: "select", dblclick: "activate" }, role: "omp.cloud.threads" },
				"threads",
			),
		);
		const middle: UiNode[] = [];
		if (t) middle.push(this.#detailOf(t, now));
		if (this.#events.length > 0) {
			middle.push(
				node(
					"section",
					{ head: [span("Live", "muted")], role: "omp.cloud.events" },
					eventLines(this.#events)
						.slice(-6)
						.map(e => {
							const label = lineLabel(e);
							const spans = [...(label === undefined ? [] : [span(`${label} `, "dim strong")]), span(clip(e.text, 140), "dim")];
							return text(spans, { wrap: "none", truncate: "end" }, String(e.seq));
						}),
					"events",
				),
			);
		}
		const actions = this.#actions(t !== undefined, update !== undefined);
		const screen = this.#d.screen;
		if (middle.length === 0 || !screen || nativeRendering()) return col([...rows, ...middle, actions], HUB_PROPS);
		const body = col(middle, { gap: "md" }, "middle");
		const whole = col([...rows, body, actions], HUB_PROPS);
		// A plain terminal cuts an overlay taller than the screen at its bottom, key row and frame included: the selected
		// thread's detail gives up the rows that do not fit, measured by painting the hub as it would be drawn.
		const fitted = canvas(width => {
			const drawn = renderBlock(body, width, { theme: screen.theme }).rows;
			const over = renderBlock(whole, width, { theme: screen.theme }).rows.length + OVERLAY_FRAME_ROWS - screen.rows();
			if (over <= 0) return drawn;
			const keep = Math.max(0, drawn.length - over - 1);
			return [...drawn.slice(0, keep), screen.theme.fg("dim", "… more of this thread: o opens it")];
		}, "middle");
		return col([...rows, fitted, actions], HUB_PROPS);
	}

	/** The selected thread as omp draws a subagent, expanded: its facts, its question and its latest turn are the row's body. */
	#detailOf(t: ThreadSummary, now: number): UiNode {
		const repo = repoLabel({ remoteURL: t.repo.remoteURL, name: t.repo.name, workspace: t.workspace });
		const parts: UiNode[] = [node("kv", { items: hoverRows(inventoryThread(t), repo, now), layout: "grid" })];
		const d = this.#detail?.id === t.id ? this.#detail : undefined;
		if (d) {
			if (d.error) parts.push(text([span(`! ${clip(d.error, 300)}`, "error")], { wrap: "word" }));
			const q = d.question;
			if (q) {
				const head = `? ${q.header ? `${q.header}: ` : ""}${clip(q.text, 400)}${q.remaining > 1 ? ` (+${q.remaining - 1} more)` : ""}`;
				parts.push(
					col(
						[
							text([span(head, "warning")], { wrap: "word" }),
							...q.options.map((o, i) => text([span(`${q.multi ? "[ ]" : "(•)"} ${o.label}`, "strong"), ...(q.recommended === i ? [span("  recommended", "success")] : []), ...(o.description ? [span(` — ${clip(o.description, 100)}`, "muted")] : [])], { wrap: "word" })),
						],
						{ role: "omp.cloud.ask", gap: "xs" },
						"question",
					),
				);
			}
			const latest = [...d.turns].reverse().find(x => x.state === "done" || x.state === "failed");
			if (latest) {
				const reply = firstLines(latest.state === "failed" ? latest.error : latest.reply, 6).join("\n");
				parts.push(
					col(
						[text([span(`Latest — turn ${latest.id} ${latest.state}${latest.title ? `: ${latest.title}` : ""}`, "muted")], { wrap: "word" }), ...(reply === "" ? [] : [md(reply)])],
						{ role: "omp.cloud.latest", gap: "xs" },
						"latest",
					),
				);
			}
		}
		const body = col(parts, { role: "omp.cloud.facts", gap: "sm" }, "facts");
		return col(() => agentNode(threadAgentView(t, { name: AGENT_IDS.get(t.id) ?? cloudJobId(t), now, expanded: true, body })), { role: "omp.cloud.detail" }, `detail-${t.id}`);
	}

	/** The keys: the list's own (not a button: nothing to click) and the actions as buttons; the thread's are left out with no thread, Update only when the owner can install one. */
	#actions(thread: boolean, update: boolean): UiNode {
		const buttons = [
			...(thread ? [row([text("Select", { wrap: "none", tone: "muted" }), kbd("up", "up"), kbd("down", "down")], { role: "omp.hint", gap: "xs", align: "center" }, "select")] : []),
			...(thread ? HUB_BUTTONS.map(b => button(b.act, b.label, b.key, b.tone)) : []),
			...(update ? [button("update", "Update", "u", "accent")] : []),
			node("spacer", { grow: 1 }, undefined, "spacer"),
			button("close", "Close", "escape"),
		];
		return row(buttons, { role: "omp.actions", gap: "sm", align: "center", wrap: true }, "actions");
	}
}

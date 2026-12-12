/**
 * `/cloud status`: a centered modal sheet (modeled on omp's `/session` `SessionInfo`) showing which cloud this session
 * talks to, access level, cluster capacity meters, connection & config details, known clouds, and models. Refresh works
 * live in place; Hub, Dashboard and Update buttons close the sheet and run that action.
 */

import { nativeRendering, signal, type KeyEvent } from "@oh-my-pi/pi-tui";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { fullAccess, youLine } from "./access";
import { capacityLine, gib } from "./capacity";
import { COUNT_BADGES, patternProviders } from "./cards";
import { cloudLines, statusLines, tilde, type CloudConfig, type Connection, type KnownCloud } from "./config";
import { plural } from "./format";
import { loginHint, serverHostOf } from "./login";
import type { Capacity, Whoami } from "./types";
import { actionButton, canvas, col, compact, kv, node, row, span, text, type TspSpan, type UiNode } from "./ui";
import { updateLine } from "./update";

/** Actions the status sheet hands back to `/cloud` when it closes. */
export type StatusSheetAction = "hub" | "dashboard" | "update";

/** Everything `/cloud status` displays, whether connected, unreachable or unconfigured. */
export interface CloudStatusData {
	cfg: CloudConfig;
	conn: Connection | undefined;
	who: Whoami | undefined;
	capacity: Capacity | undefined;
	known: KnownCloud[];
	chosen: boolean;
	sessionModel: string;
	thinking: string;
	/** Non-empty when resolution or `whoami` failed. */
	failure: string;
}

export interface StatusSheetDeps {
	initial: CloudStatusData;
	load(): Promise<CloudStatusData>;
	copy(value: string): Promise<void> | void;
	done(action: StatusSheetAction | undefined): void;
	/** Screen height and theme in a plain terminal so tall status views scroll cleanly instead of losing the action row. */
	screen?: { rows(): number; theme: Theme };
}

/** Rows the overlay frame takes in a plain terminal (top + bottom borders). */
const OVERLAY_FRAME_ROWS = 2;

/**
 * Plain-text lines for `/cloud status`: used outside omp's interactive TUI (RPC, print mode) and as the fallback card
 * body when a host has no overlay support. Never carries a token.
 */
export function statusPlainLines(d: CloudStatusData): { lines: string[]; ok: boolean } {
	const { cfg, conn, who, capacity, known, chosen, sessionModel, thinking, failure } = d;
	const lines = [who ? ["☁ omp-cloud", who.service.name, who.service.version === "" ? "" : `omp-cloud ${who.service.version}`].filter(part => part !== "").join(" · ") : "☁ omp-cloud"];
	if (who) {
		lines.push(`  you: ${youLine(who)}`);
		const updating = who.update ? updateLine(who.update, fullAccess(who)) : undefined;
		if (who.update && updating) lines.push(`  updates: ${who.update.mode} · ${updating}`);
		if (capacity) lines.push(`  capacity: ${capacityLine(capacity)}`);
	}
	lines.push(...statusLines(cfg, conn));
	if (known.length > 1 || chosen) {
		lines.push(...cloudLines(cfg, known, conn?.source, chosen).map(l => `  ${l}`));
		if (known.some(c => c.source !== conn?.source)) lines.push("  switch: /cloud use <cloud> (this session) · /cloud use <cloud> --default (new sessions)");
	}
	if (!conn || !who) {
		lines.push(`  ${failure}`);
		return { lines, ok: false };
	}
	const providers = patternProviders(who.modelPatterns);
	lines.push(
		`  runs: ${providers.length > 0 ? providers.join(", ") : `no providers yet (${loginHint("<provider>", serverHostOf(conn.paired), fullAccess(who))})`}`,
		sessionModel === ""
			? `  a handoff from here runs: the service's fallback model, ${who.defaultModel || "none"}`
			: `  a handoff from here runs: ${sessionModel}${thinking ? ` (thinking ${thinking})` : ""}, this session's model`,
		`  fallback for requests that name no model: ${who.defaultModel || "none"} · omp ${who.ompVersion || "?"}`,
	);
	return { lines, ok: true };
}

/** One click-to-copy identity row, matching omp's `SessionInfo` `IdentityField`. */
function copyField(key: string, label: string, value: string, act: string, tooltip: string): UiNode {
	return row(
		[
			text([span(label, "muted")], { role: "omp.info.label", shrink: 0, wrap: "none" }, "label"),
			row(
				[
					text([span(value, "mono")], { grow: 1, shrink: 1, truncate: "middle" }, "text"),
					node("icon", { role: "omp.info.copy.ic", name: "copy", aria: tooltip }, undefined, "ic"),
				],
				{ role: "omp.info.copy", align: "center", gap: "sm", grow: 1, shrink: 1, title: tooltip, actions: { click: act }, href: value },
				"value",
			),
		],
		{ role: "omp.info.field", align: "center", gap: "md" },
		key,
	);
}

/** One labeled bar meter for cluster capacity, modeled on omp's `ContextMeter`. */
function capacityMeter(key: string, label: string, used: number, total: number, detail: string): UiNode {
	const ratio = total > 0 ? Math.min(1, Math.max(0, used / total)) : 0;
	const pct = total > 0 ? Math.round(ratio * 100) : 0;
	return col(
		[
			row(
				[
					text(label, { grow: 1, shrink: 1, truncate: "end" }, "label"),
					text([span(detail, "mono muted"), span("  "), span(`${pct}%`, "mono strong")], { shrink: 0, wrap: "none" }, "value"),
				],
				{ role: "omp.info.contextHead", align: "baseline" },
				"head",
			),
			node("meter", { style: "bar", size: "md", value: ratio, thresholds: { warn: 0.75, bad: 0.9 }, title: `${label}: ${detail} (${pct}%)` }, undefined, "meter"),
		],
		{ role: "omp.info.context", gap: "none" },
		key,
	);
}

/** The status sheet overlay: `view` is handed to `ctx.ui.custom(..., { overlay: true })`. */
export class StatusSheet {
	readonly #d: StatusSheetDeps;
	#data: CloudStatusData;
	#refreshing = false;
	#copied = "";
	#copyTimer: Timer | undefined;
	#scroll = 0;
	#maxScroll = 0;
	#closed = false;
	readonly #revision = signal(0);
	readonly view: UiNode;

	constructor(deps: StatusSheetDeps) {
		this.#d = deps;
		this.#data = deps.initial;
		this.view = node(
			"overlay",
			{
				role: "omp.overlay.cloudStatus",
				size: "md",
				anchor: "center",
				modal: true,
				head: deps.initial.who?.service.name ? `☁ omp-cloud · ${deps.initial.who.service.name}` : "☁ omp-cloud status",
			},
			() => {
				this.#revision();
				return this.#render();
			},
			undefined,
			{
				onKey: key => this.#onKey(key),
				onAction: act => this.#onAction(act),
			},
		);
	}

	dispose(): void {
		this.#closed = true;
		clearTimeout(this.#copyTimer);
		this.#copyTimer = undefined;
	}

	#changed(): void {
		if (!this.#closed) this.#revision.update(n => n + 1);
	}

	#updateReady(): string | undefined {
		const who = this.#data.who;
		return who && fullAccess(who) && who.update?.state === "ready" && who.update.available !== null ? who.update.available : undefined;
	}

	async refresh(): Promise<void> {
		if (this.#refreshing || this.#closed) return;
		this.#refreshing = true;
		this.#changed();
		try {
			this.#data = await this.#d.load();
		} finally {
			this.#refreshing = false;
			this.#changed();
		}
	}

	#copy(label: string, value: string): void {
		void this.#d.copy(value);
		this.#copied = label;
		clearTimeout(this.#copyTimer);
		this.#copyTimer = setTimeout(() => {
			this.#copied = "";
			this.#changed();
		}, 2000);
		this.#changed();
	}

	#close(action: StatusSheetAction | undefined): void {
		if (this.#closed) return;
		this.dispose();
		this.#d.done(action);
	}

	#moveScroll(delta: number): void {
		const next = Math.max(0, Math.min(this.#maxScroll, this.#scroll + delta));
		if (next === this.#scroll) return;
		this.#scroll = next;
		this.#changed();
	}

	#onKey(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		if (key.id === "escape" || key.id === "q" || key.id === "ctrl+c") {
			this.#close(undefined);
			return true;
		}
		if (key.id === "r") {
			void this.refresh();
			return true;
		}
		if (key.id === "h" && this.#data.who) {
			this.#close("hub");
			return true;
		}
		if (key.id === "d" && this.#data.who) {
			this.#close("dashboard");
			return true;
		}
		if (key.id === "u" && this.#updateReady()) {
			this.#close("update");
			return true;
		}
		if (key.id === "down" || key.id === "j") {
			this.#moveScroll(1);
			return true;
		}
		if (key.id === "up" || key.id === "k") {
			this.#moveScroll(-1);
			return true;
		}
		if (key.id === "pagedown") {
			this.#moveScroll(8);
			return true;
		}
		if (key.id === "pageup") {
			this.#moveScroll(-8);
			return true;
		}
		return false;
	}

	#onAction(act: string): void {
		switch (act) {
			case "close":
				this.#close(undefined);
				return;
			case "refresh":
				void this.refresh();
				return;
			case "hub":
				if (this.#data.who) this.#close("hub");
				return;
			case "dashboard":
				if (this.#data.who) this.#close("dashboard");
				return;
			case "update":
				if (this.#updateReady()) this.#close("update");
				return;
			case "copy-url":
				if (this.#data.conn?.url) this.#copy("URL", this.#data.conn.url);
				return;
			case "copy-fp":
				if (this.#data.conn?.paired?.server.fingerprint) this.#copy("fingerprint", this.#data.conn.paired.server.fingerprint);
				return;
		}
	}

	#sections(): UiNode[] {
		const { cfg, conn, who, capacity, known, chosen, sessionModel, thinking, failure } = this.#data;
		const updateReady = this.#updateReady();
		const sections: UiNode[] = [];

		// Status badges row
		const badges: UiNode[] = [
			who
				? node("badge", { text: "connected", tone: "success" }, undefined, "state")
				: conn
					? node("badge", { text: "unreachable", tone: "error" }, undefined, "state")
					: node("badge", { text: "not configured", tone: "warning" }, undefined, "state"),
		];
		if (who?.service.version) badges.push(node("badge", { text: `omp-cloud ${who.service.version}`, tone: "neutral" }, undefined, "version"));
		if (who) badges.push(node("badge", { text: fullAccess(who) ? "full access" : "threads only", tone: fullAccess(who) ? "accent" : "warning" }, undefined, "access"));
		if (updateReady) badges.push(node("badge", { text: `update ${updateReady} ready`, tone: "warning" }, undefined, "update"));
		if (this.#refreshing) badges.push(node("spinner", { style: "dots", label: "Refreshing…", tone: "muted" }, undefined, "spin"));
		if (this.#copied) badges.push(node("badge", { text: `copied ${this.#copied}`, tone: "success" }, undefined, "copied"));
		sections.push(row(badges, { gap: "sm", align: "center", wrap: true, role: "omp.cloud.status.head" }, "head"));

		// Failure notice
		if (failure !== "") {
			sections.push(
				row(
					[node("icon", { name: "error", tone: "error" }, undefined, "ic"), text([span(failure, "error")], { wrap: "word", grow: 1 }, "msg")],
					{ role: "omp.notice.error", tone: "error", gap: "sm", align: "start" },
					"error",
				),
			);
		}

		// Service section
		if (who) {
			const updating = who.update ? updateLine(who.update, fullAccess(who)) : undefined;
			const threadSpans: TspSpan[] = [];
			for (const b of COUNT_BADGES) {
				const n = who.threads[b.phase];
				if (n <= 0) continue;
				if (threadSpans.length > 0) threadSpans.push(span(" · ", "dim"));
				threadSpans.push(span(`${n} ${b.phase}`, b.tone === "neutral" ? "muted" : b.tone));
			}
			if (who.threads.starting > 0) {
				if (threadSpans.length > 0) threadSpans.push(span(" · ", "dim"));
				threadSpans.push(span(`${who.threads.starting} starting`, "accent"));
			}
			if (threadSpans.length === 0) threadSpans.push(span("none", "muted"));

			const serviceKv = kv(
				[
					["Cloud", who.service.name ? [span(who.service.name, "strong")] : undefined],
					["You", youLine(who)],
					["Updates", who.update && updating ? `${who.update.mode} · ${updating}` : undefined],
					["Threads", threadSpans],
					["VMs", `${who.vms.running} running · ${who.vms.paused} paused`],
					["Cloud omp", [span(who.ompVersion || "?", "mono")]],
				],
				{ layout: "grid", role: "omp.info.kv" },
				"service-kv",
			);
			if (serviceKv) sections.push(node("section", { head: "Service", role: "omp.info.group" }, [serviceKv], "service"));
		}

		// Capacity section
		if (capacity) {
			const capChildren: UiNode[] = [];
			if (!capacity.available) {
				capChildren.push(text([span(`Unavailable: ${capacity.problem || "the service did not say why"}`, "warning")], { wrap: "word" }, "unavailable"));
			} else {
				capChildren.push(
					capacityMeter("vcpu", "vCPU", capacity.vcpus.allocated, capacity.vcpus.total, `${capacity.vcpus.allocated} / ${capacity.vcpus.total}`),
					capacityMeter("mem", "Memory", capacity.memoryMB.allocated, capacity.memoryMB.total, `${gib(capacity.memoryMB.allocated)} / ${gib(capacity.memoryMB.total)} GiB`),
				);
				if (capacity.vms.cloud.limit > 0) {
					capChildren.push(capacityMeter("vms", "VMs", capacity.vms.cloud.running, capacity.vms.cloud.limit, `${capacity.vms.cloud.running} / ${capacity.vms.cloud.limit}`));
				}
				const meta: UiNode[] = [text([span(plural(capacity.machines.total, "machine"), "muted")], { wrap: "none" }, "machines")];
				if (capacity.vms.cloud.limit === 0) meta.push(text([span(`· ${capacity.vms.cloud.running} VMs running`, "muted")], { wrap: "none" }, "vms-count"));
				if (capacity.cluster.versionSkew) meta.push(node("badge", { text: "vibemon versions differ", tone: "warning" }, undefined, "skew"));
				capChildren.push(row(meta, { gap: "sm", align: "center", wrap: true }, "meta"));
			}
			sections.push(node("section", { head: "Capacity", role: "omp.info.group" }, capChildren, "capacity"));
		}

		// Connection section
		const connChildren: UiNode[] = [];
		const paired = conn?.paired;
		if (conn?.url) connChildren.push(copyField("url", "URL", conn.url, "copy-url", `Copy ${conn.url}`));
		if (paired) connChildren.push(copyField("fp", "Server", paired.server.fingerprint, "copy-fp", "Copy server fingerprint"));
		const originText = (from: "env" | "personal" | undefined): string => (from === "env" ? "env" : tilde(cfg.personalFile, cfg.home));
		const connPairs: [string, TspSpan[] | string | undefined][] = paired
			? [
					["Source", `paired device (${tilde(cfg.connectionFile, cfg.home)})`],
					["Device", `${paired.device.name} (${paired.device.id.slice(0, 8)})`],
				]
			: [
					["URL", conn?.url ? undefined : cfg.url ? `${cfg.url} (${originText(cfg.urlFrom)})` : [span("not set", "muted")]],
					["Token", cfg.token && cfg.tokenFrom ? `set (${originText(cfg.tokenFrom)})${cfg.ignored.includes("token") ? " · repo value ignored" : ""}` : [span("not set", "muted")]],
				];
		if (cfg.use !== undefined) connPairs.push(["Default cloud", `${cfg.use} (${tilde(cfg.personalFile, cfg.home)})`]);
		connPairs.push(["Delivery", `${cfg.deliver} (${cfg.deliverFrom === undefined ? "default" : originText(cfg.deliverFrom)})`]);
		if (cfg.repoFile !== undefined) connPairs.push(["Repository file", [span(cfg.repoFile, "path")]]);
		const connKv = kv(connPairs, { layout: "grid", role: "omp.info.kv" }, "conn-kv");
		if (connKv) connChildren.push(connKv);
		if (conn?.ignoredToken !== undefined) {
			const where = conn.ignoredToken === "env" ? "OMP_CLOUD_TOKEN is set" : `token in ${tilde(cfg.personalFile, cfg.home)} is set`;
			connChildren.push(text([span(`${where} and ignored: using paired connection (/cloud disconnect leaves it)`, "warning")], { wrap: "word" }, "ignored-token"));
		}
		for (const [i, w] of cfg.warnings.entries()) {
			connChildren.push(text([span(`warning: ${w}`, "warning")], { wrap: "word" }, `warn-${i}`));
		}
		sections.push(node("section", { head: "Connection", role: "omp.info.group" }, connChildren, "connection"));

		// Known clouds section
		if (known.length > 1 || chosen) {
			const cloudRows: UiNode[] = known.map(c => {
				const active = c.source === conn?.source;
				return row(
					compact([
						text([span(c.source, active ? "strong accent" : "strong")], { wrap: "none" }, "src"),
						active ? node("badge", { text: chosen ? "this session" : "active", tone: "accent" }, undefined, "active") : undefined,
						c.url ? text([span(c.url, "mono")], { truncate: "middle" }, "url") : undefined,
						text([span(`(${c.where})`, "muted")], { wrap: "word", grow: 1 }, "where"),
					]),
					{ gap: "sm", align: "center", wrap: true },
					c.source,
				);
			});
			if (known.some(c => c.source !== conn?.source)) {
				cloudRows.push(
					text(
						[span("Switch: ", "muted"), span("/cloud use <cloud>", "code"), span(" (session) · ", "muted"), span("/cloud use <cloud> --default", "code"), span(" (new sessions)", "muted")],
						{ wrap: "word" },
						"switch-hint",
					),
				);
			}
			sections.push(node("section", { head: "Clouds", role: "omp.info.group" }, cloudRows, "clouds"));
		}

		// Models section
		if (who && conn) {
			const providers = patternProviders(who.modelPatterns);
			const modelKv = kv(
				[
					[
						"Providers",
						providers.length > 0
							? providers.join(", ")
							: [span(`none yet (${loginHint("<provider>", serverHostOf(conn.paired), fullAccess(who))})`, "warning")],
					],
					[
						"Handoff runs",
						sessionModel === ""
							? `fallback (${who.defaultModel || "none"})`
							: [span(sessionModel, "mono"), ...(thinking ? [span(` · thinking ${thinking}`, "muted")] : []), span(" · this session's model", "muted")],
					],
					["Fallback", [span(who.defaultModel || "none", "mono")]],
				],
				{ layout: "grid", role: "omp.info.kv" },
				"models-kv",
			);
			if (modelKv) sections.push(node("section", { head: "Models", role: "omp.info.group" }, [modelKv], "models"));
		}

		return sections;
	}

	#actions(): UiNode {
		const connected = this.#data.who !== undefined;
		const updateReady = this.#updateReady();
		const buttons = compact([
			actionButton({ id: "refresh", label: "Refresh", keys: ["r"], title: "Refresh status  r", disabled: this.#refreshing, busy: this.#refreshing }),
			connected ? actionButton({ id: "hub", label: "Hub", keys: ["h"], title: "Open cloud hub  h" }) : undefined,
			connected ? actionButton({ id: "dashboard", label: "Dashboard", keys: ["d"], title: "Open dashboard  d" }) : undefined,
			updateReady ? actionButton({ id: "update", label: `Update ${updateReady}`, keys: ["u"], tone: "accent", title: `Install omp-cloud ${updateReady}  u` }) : undefined,
			node("spacer", { grow: 1 }, undefined, "spacer"),
			actionButton({ id: "close", label: "Close", keys: ["escape"], title: "Close  esc" }),
		]);
		return row(buttons, { role: "omp.actions", gap: "sm", align: "center", wrap: true }, "actions");
	}

	#render(): UiNode {
		const sections = this.#sections();
		const actions = this.#actions();
		const screen = this.#d.screen;
		if (!screen || nativeRendering()) return col([...sections, actions], { role: "omp.cloud.status", gap: "md" });
		const body = col(sections, { gap: "md" }, "body");
		const whole = col([body, actions], { role: "omp.cloud.status", gap: "md" });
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
			const slice = drawn.slice(offset, offset + viewport);
			return [...slice, screen.theme.fg("dim", `↑/↓ scroll (${offset + 1}-${Math.min(drawn.length, offset + viewport)} of ${drawn.length})`)];
		}, "body");
		return col([fitted, actions], { role: "omp.cloud.status", gap: "md" });
	}
}

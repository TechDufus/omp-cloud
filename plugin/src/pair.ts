/**
 * `/cloud pair`: a transient overlay on the server machine that shows a pairing code, copies it to the clipboard, waits
 * for a device to redeem it and asks the owner to approve that device. The code lives only in this overlay (and the
 * clipboard): it is never put in a card, a notification or anything the model sees. Esc closes the overlay and cancels
 * the offer unless it paired.
 */

import { signal, type KeyEvent } from "@oh-my-pi/pi-tui";
import { countdown } from "./connect";
import { clip } from "./format";
import type { DeviceAccess, OfferState, OfferStatus, PairingOffer } from "./types";
import { actionButton, col, compact, kv, node, row, span, text, type UiNode } from "./ui";

export interface PairApi {
	pairingOffer(id: string): Promise<OfferState>;
	approvePairing(id: string, access: DeviceAccess): Promise<void>;
	declinePairing(id: string): Promise<void>;
	cancelPairing(id: string): Promise<void>;
}

/** How the overlay ended: with a device paired, or closed in `status`. */
export type PairOutcome = { kind: "paired"; name: string } | { kind: "closed"; status: OfferStatus };

export interface PairDeps {
	api: PairApi;
	offer: PairingOffer;
	/** Puts text on the clipboard, best effort: omp's `copyToClipboard` (OSC 52, then a native copy) gives no failure signal, so a resolved call does not mean the text arrived. Called once. */
	copy(text: string): Promise<void>;
	done(result: PairOutcome): void;
	now?(): number;
	/** Milliseconds between polls of the offer; 1000 by default. */
	pollMs?: number;
	/** Milliseconds the overlay stays after the device paired; 1500 by default. */
	lingerMs?: number;
}

const TERMINAL: readonly OfferStatus[] = ["paired", "declined", "cancelled", "burned", "expired"];

const COPY_TEXT = "code sent to your clipboard; if pasting fails, copy the code above";

const NEXT_TEXT = "on the other machine: /cloud connect, then paste it";

const STATUS_TEXT: Partial<Record<OfferStatus, string>> = {
	open: "waiting for a device",
	approved: "approved: waiting for the device to collect its token…",
	declined: "declined; nothing was paired",
	cancelled: "cancelled",
	burned: "burned: too many wrong attempts on this code",
	expired: "expired",
};

/** The pairing overlay: `view` is what `ctx.ui.custom` shows. `start` begins polling; `dispose` stops it and cancels an offer that did not pair. */
export class PairComponent {
	readonly #d: PairDeps;
	#offer: OfferState;
	#error = "";
	#busy = false;
	#copied = false;
	#finished = false;
	#timer: Timer | undefined;
	#closeTimer: Timer | undefined;
	#polling = false;
	/** Bumped after every poll, which also moves the countdown on: the view's one region rebuilds then. */
	readonly #revision = signal(0);
	/** The status, the keys that act now, the countdown and, until the offer ends, the code (one monospace run that wraps by character). */
	readonly view: UiNode;

	constructor(deps: PairDeps) {
		this.#d = deps;
		this.#offer = { id: deps.offer.id, status: "open", expiresAt: deps.offer.expiresAt, request: null, device: null };
		this.view = node(
			"overlay",
			{ role: "omp.cloud.pair", size: "md", anchor: "center", modal: true, head: "☁ pair a device" },
			() => {
				this.#revision();
				return this.#pair();
			},
			undefined,
			{
				onKey: key => this.#onKey(key),
				onAction: act => this.#onAction(act),
			},
		);
	}

	get status(): OfferStatus {
		return this.#offer.status;
	}

	start(): void {
		void this.#poll();
		this.#timer = setInterval(() => void this.#poll(), this.#d.pollMs ?? 1000);
		// Best effort, once: the host's copy has no failure signal, so the overlay only claims an attempt.
		void this.#d.copy(this.#d.offer.code).catch(() => {});
	}

	dispose(): void {
		clearInterval(this.#timer);
		clearTimeout(this.#closeTimer);
		this.#timer = undefined;
		this.#closeTimer = undefined;
		if (!this.#finished) this.#cancel();
		this.#finished = true;
	}

	/** Cancels the offer unless it paired; failures are ignored (the offer expires on its own in minutes). */
	#cancel(): void {
		if (this.#offer.status !== "paired") void this.#d.api.cancelPairing(this.#offer.id).catch(() => {});
	}

	async #poll(): Promise<void> {
		if (this.#polling || this.#finished) return;
		this.#polling = true;
		try {
			const offer = await this.#d.api.pairingOffer(this.#d.offer.id);
			if (this.#finished) return;
			this.#offer = offer;
			this.#error = "";
			if (offer.status === "paired") {
				clearInterval(this.#timer);
				this.#timer = undefined;
				this.#closeTimer ??= setTimeout(() => this.#finish({ kind: "paired", name: offer.device?.name ?? "" }), this.#d.lingerMs ?? 1500);
			} else if (TERMINAL.includes(offer.status)) {
				clearInterval(this.#timer);
				this.#timer = undefined;
			}
		} catch (e) {
			this.#error = e instanceof Error ? e.message : String(e);
		} finally {
			this.#polling = false;
			if (!this.#finished) this.#revision.update(n => n + 1);
		}
	}

	#finish(outcome: PairOutcome): void {
		if (this.#finished) return;
		clearInterval(this.#timer);
		clearTimeout(this.#closeTimer);
		if (outcome.kind !== "paired") this.#cancel();
		this.#finished = true;
		this.#d.done(outcome);
	}

	/** Approves the device that waits with `full` or `threads` access, or declines it; the poll then shows the result. */
	async #decide(choice: DeviceAccess | "decline"): Promise<void> {
		if (this.#busy || this.#offer.status !== "pending") return;
		this.#busy = true;
		try {
			await (choice === "decline" ? this.#d.api.declinePairing(this.#offer.id) : this.#d.api.approvePairing(this.#offer.id, choice));
			this.#error = "";
		} catch (e) {
			this.#error = e instanceof Error ? e.message : String(e);
		} finally {
			this.#busy = false;
		}
		await this.#poll();
	}

	#onKey(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		if (key.id === "escape" || key.id === "q" || key.id === "ctrl+c") {
			this.#finish(this.#offer.status === "paired" ? { kind: "paired", name: this.#offer.device?.name ?? "" } : { kind: "closed", status: this.#offer.status });
			return true;
		}
		const choice = key.id === "y" ? "full" : key.id === "t" ? "threads" : key.id === "n" ? "decline" : undefined;
		if (choice === undefined) return false;
		void this.#decide(choice);
		return true;
	}

	#onAction(act: string): void {
		if (act === "close") {
			this.#finish(this.#offer.status === "paired" ? { kind: "paired", name: this.#offer.device?.name ?? "" } : { kind: "closed", status: this.#offer.status });
			return;
		}
		if (act === "copy") {
			this.#copied = true;
			void this.#d.copy(this.#d.offer.code).catch(() => {});
			this.#revision.update(n => n + 1);
			return;
		}
		if (act === "full" || act === "threads" || act === "decline") {
			void this.#decide(act);
		}
	}

	/** The status sentence, and the keys that act now. */
	#state(): { status: string; keys: string; tone: "muted" | "warning" | "success" | "error" } {
		const o = this.#offer;
		if (o.status === "pending" && o.request) {
			const r = o.request;
			return {
				status: `${clip(r.name, 64)} · ${clip(r.platform, 32)} · ${clip(r.address, 64)} wants to pair`,
				keys: "y approve with full access · t approve with threads-only access · n decline · esc cancel",
				tone: "warning",
			};
		}
		if (o.status === "paired") return { status: `paired ${clip(o.device?.name ?? "", 64)}`, keys: "esc close", tone: "success" };
		const bad = o.status === "declined" || o.status === "burned" || o.status === "expired" || o.status === "cancelled";
		return { status: STATUS_TEXT[o.status] ?? o.status, keys: TERMINAL.includes(o.status) ? "esc close" : "esc cancel", tone: bad ? "error" : "muted" };
	}

	#remaining(): string {
		const left = Date.parse(this.#offer.expiresAt) - (this.#d.now?.() ?? Date.now());
		return TERMINAL.includes(this.#offer.status) || Number.isNaN(left) ? "" : `expires in ${countdown(left)}`;
	}

	#pair(): UiNode {
		const o = this.#offer;
		const st = this.#state();
		const remaining = this.#remaining();
		const terminal = TERMINAL.includes(o.status);
		const pending = o.status === "pending" && o.request !== null;
		const rows: UiNode[] = [];
		if (o.status === "open") {
			rows.push(
				row(
					compact([
						node("spinner", { style: "orbit", label: st.status, tone: "muted" }, undefined, "waiting"),
						remaining ? node("badge", { text: remaining, tone: "neutral" }, undefined, "expires") : undefined,
					]),
					{ gap: "sm", align: "center", wrap: true },
					"head",
				),
			);
		} else {
			rows.push(
				row(
					compact([
						text([span(st.status, st.tone)], { wrap: "word", grow: 1 }, "status"),
						remaining ? node("badge", { text: remaining, tone: pending ? "warning" : "neutral" }, undefined, "expires") : undefined,
					]),
					{ gap: "sm", align: "center", wrap: true },
					"head",
				),
			);
		}
		if (pending && o.request) {
			const req = kv(
				[
					["Device", [span(clip(o.request.name, 64), "strong")]],
					["Platform", clip(o.request.platform, 32)],
					["Address", [span(clip(o.request.address, 64), "mono")]],
				],
				{ layout: "grid" },
				"request",
			);
			if (req) rows.push(req);
		}
		rows.push(text([span([st.keys, remaining].filter(Boolean).join(" · "), "dim")], { wrap: "word" }, "hints"));
		if (this.#error) rows.push(text([span(`! ${clip(this.#error, 200)}`, "error")], { wrap: "word" }, "error"));
		if (!terminal) {
			rows.push(
				row(
					[
						text([span(this.#d.offer.code, "accent mono strong")], { wrap: "char", grow: 1 }, "value"),
						node("icon", { name: "copy", aria: "Copy pairing code" }, undefined, "icon"),
					],
					{ role: "omp.login.code", gap: "sm", align: "center", actions: { click: "copy" }, href: this.#d.offer.code, title: "Copy pairing code" },
					"code",
				),
				text([span(this.#copied ? "code copied to your clipboard" : COPY_TEXT, this.#copied ? "success" : "muted")], { wrap: "word" }, "copyNote"),
				text([span(NEXT_TEXT, "muted")], { wrap: "word" }, "next"),
			);
		}
		const buttons = pending
			? [
					actionButton({ id: "full", label: "Approve (full)", keys: ["y"], tone: "accent", title: "Approve with full access  y", disabled: this.#busy, busy: this.#busy }),
					actionButton({ id: "threads", label: "Approve (threads)", keys: ["t"], title: "Approve with threads-only access  t", disabled: this.#busy }),
					actionButton({ id: "decline", label: "Decline", keys: ["n"], tone: "error", title: "Decline device  n", disabled: this.#busy }),
					node("spacer", { grow: 1 }, undefined, "spacer"),
					actionButton({ id: "close", label: "Cancel", keys: ["escape"], title: "Cancel  esc" }),
				]
			: [
					...(!terminal ? [actionButton({ id: "copy", label: this.#copied ? "Copied" : "Copy code", icon: "copy", title: "Copy pairing code to clipboard" })] : []),
					node("spacer", { grow: 1 }, undefined, "spacer"),
					actionButton({ id: "close", label: terminal ? "Close" : "Cancel", keys: ["escape"], title: terminal ? "Close  esc" : "Cancel  esc" }),
				];
		rows.push(row(buttons, { role: "omp.actions", gap: "sm", align: "center", wrap: true }, "actions"));
		return col(rows, { gap: "sm" });
	}
}

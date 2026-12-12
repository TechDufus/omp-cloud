import { afterEach, describe, expect, test } from "bun:test";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { PairComponent, type PairApi, type PairOutcome } from "../src/pair";
import type { OfferState, OfferStatus, PairingOffer } from "../src/types";
import { until } from "./fakes";
import { press } from "./overlay";
import { paint, tree, walk } from "./ui-tree";

const CODE = "ompc1:AbCdEfGhIjKl:s3cr3tS3cr3tS3cr3tS3cr3t:abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ@10.0.0.42:8443,workstation.local:8443";
const OFFER: PairingOffer = { id: "AbCdEfGhIjKl", code: CODE, expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(), fingerprint: "SHA256:x", addresses: ["10.0.0.42:8443"] };

interface Rig {
	pair: PairComponent;
	calls: string[];
	outcomes: PairOutcome[];
	/** How many times the overlay asked the service for the offer. */
	polls: () => number;
	/** What the overlay put on the clipboard, in order. */
	copies: string[];
	/** The status the fake service reports; change it to move the pairing along. */
	set(status: OfferStatus, over?: Partial<OfferState>): void;
	fail(message: string | undefined): void;
}

const made: PairComponent[] = [];
afterEach(() => {
	for (const p of made.splice(0)) p.dispose();
});

function rig(opts: { copyFails?: boolean; pollMs?: number; lingerMs?: number; now?: () => number; offer?: PairingOffer } = {}): Rig {
	let state: OfferState = { id: OFFER.id, status: "open", expiresAt: OFFER.expiresAt, request: null, device: null };
	let failure: string | undefined;
	const calls: string[] = [];
	const outcomes: PairOutcome[] = [];
	let polls = 0;
	const copies: string[] = [];
	const api: PairApi = {
		pairingOffer: async () => {
			polls++;
			if (failure) throw new Error(failure);
			return state;
		},
		approvePairing: async (id, access) => void calls.push(`approve ${id} ${access}`),
		declinePairing: async id => void calls.push(`decline ${id}`),
		cancelPairing: async id => void calls.push(`cancel ${id}`),
	};
	const pair = new PairComponent({
		api,
		offer: opts.offer ?? OFFER,
		copy: async text => {
			copies.push(text);
			if (opts.copyFails) throw new Error("no clipboard");
		},
		done: o => void outcomes.push(o),
		pollMs: opts.pollMs ?? 5,
		lingerMs: opts.lingerMs ?? 10,
		now: opts.now,
	});
	made.push(pair);
	pair.start();
	return {
		pair,
		calls,
		outcomes,
		polls: () => polls,
		copies,
		set: (status, over = {}) => void (state = { ...state, status, ...over }),
		fail: m => void (failure = m),
	};
}

/** What a plain terminal shows of the overlay, one string per row. */
const rows = (r: Rig, width = 120): string[] => paint(r.pair.view, width);
const text = (r: Rig, width = 120): string => rows(r, width).join("\n");
const REQUEST = { name: "laptop", platform: "linux", address: "10.0.0.7", at: "2026-10-20T00:00:00.000Z" };

/** The rows between the frame's sides, without the frame. */
const inside = (all: readonly string[]): string[] => all.filter(l => l.startsWith("│")).map(l => l.slice(1, -1).trim());

describe("the pair overlay", () => {
	test("shows the code in full, the countdown and how to cancel while it waits for a device, and no QR", async () => {
		const r = rig();
		const all = rows(r, 100);
		expect(all[0]).toContain("pair a device");
		expect(text(r, 100)).toContain("waiting for a device");
		expect(text(r, 100)).toMatch(/esc cancel · expires in [45]:\d\d/);
		// The code is wrapped over rows of its own and reads back whole.
		const chunks = inside(all).filter(l => /^\S+$/.test(l) && CODE.includes(l));
		expect(chunks.join("")).toBe(CODE);
		// Narrow: the same code wraps over more rows.
		const narrow = inside(rows(r, 30)).filter(l => /^\S+$/.test(l) && CODE.includes(l));
		expect(narrow.length).toBeGreaterThan(chunks.length);
		expect(narrow.join("")).toBe(CODE);
		// No QR: no inverse-video modules, no block glyphs, no mention of one.
		expect(text(r, 100)).not.toMatch(/[▀▄█]|\x1b\[47m|QR/);
	});

	test("every row fits the width, narrow or not", () => {
		const r = rig();
		for (const w of [20, 30, 60, 90, 140]) {
			for (const row of rows(r, w)) expect(visibleWidth(row)).toBeLessThanOrEqual(w);
		}
	});

	test("the code is copied once, when the overlay opens, and the overlay words it as an attempt", async () => {
		const r = rig();
		await until(() => r.copies.length > 0);
		expect(r.copies).toEqual([CODE]);
		expect(text(r)).toContain("code sent to your clipboard; if pasting fails, copy the code above");
		expect(text(r)).not.toContain("copied to your clipboard");
		expect(text(r)).toContain("on the other machine: /cloud connect, then paste it");
		r.set("pending", { request: REQUEST });
		await until(() => text(r).includes("wants to pair"));
		press(r.pair.view, "y");
		await until(() => r.calls.length > 0);
		expect(r.copies).toEqual([CODE]);
	});

	test("a copy that rejects changes nothing: the code stays on screen to copy by hand", async () => {
		const r = rig({ copyFails: true });
		await until(() => r.copies.length > 0);
		expect(r.copies).toEqual([CODE]);
		expect(inside(rows(r, 200)).join("")).toContain(CODE);
		expect(text(r)).toContain("copy the code above");
	});

	test("a finished offer no longer shows the code or the copy note", async () => {
		const r = rig();
		r.set("expired");
		await until(() => text(r).includes("expired"));
		expect(text(r)).not.toContain("clipboard");
		expect(text(r)).not.toContain("s3cr3t");
	});

	test("a device that redeemed the code is shown with its name, platform and address, and y approves it once with full access", async () => {
		const r = rig();
		r.set("pending", { request: REQUEST });
		await until(() => text(r).includes("laptop · linux · 10.0.0.7 wants to pair"));
		expect(text(r)).toContain("y approve with full access · t approve with threads-only access · n decline · esc cancel");

		expect(press(r.pair.view, "y")).toBe(true);
		press(r.pair.view, "y");
		await until(() => r.calls.length > 0);
		expect(r.calls).toEqual([`approve ${OFFER.id} full`]);
	});

	test("t approves with threads-only access", async () => {
		const r = rig();
		r.set("pending", { request: REQUEST });
		await until(() => text(r).includes("wants to pair"));
		press(r.pair.view, "t");
		await until(() => r.calls.length > 0);
		expect(r.calls).toEqual([`approve ${OFFER.id} threads`]);
	});

	test("n declines", async () => {
		const r = rig();
		r.set("pending", { request: REQUEST });
		await until(() => text(r).includes("wants to pair"));
		press(r.pair.view, "n");
		await until(() => r.calls.length > 0);
		expect(r.calls).toEqual([`decline ${OFFER.id}`]);
		r.set("declined");
		await until(() => text(r).includes("declined"));
		// A finished offer no longer shows the code.
		expect(text(r)).not.toContain("s3cr3t");
	});

	test("y and n do nothing until a device waits", async () => {
		const r = rig();
		press(r.pair.view, "y");
		press(r.pair.view, "t");
		press(r.pair.view, "n");
		const before = r.polls();
		await until(() => r.polls() >= before + 2);
		expect(r.calls).toEqual([]);
	});

	test("a key the overlay has no use for, and a key release, are left to the host", () => {
		const r = rig();
		expect(press(r.pair.view, "z")).toBe(false);
		expect(r.pair.view.handlers.onKey?.({ id: "escape", kind: "release", raw: "\x1b" })).toBe(false);
		expect(r.outcomes).toEqual([]);
	});

	test("once the device paired the overlay says so, closes by itself and does not cancel", async () => {
		const r = rig();
		r.set("paired", { device: { id: "d1", name: "laptop" } });
		await until(() => r.outcomes.length > 0);
		expect(r.outcomes).toEqual([{ kind: "paired", name: "laptop" }]);
		expect(text(r)).toContain("paired laptop");
		r.pair.dispose();
		expect(r.calls).toEqual([]);
	});

	test("Esc and q close the overlay and cancel the offer; ctrl+c too", async () => {
		for (const key of ["escape", "q", "ctrl+c"]) {
			const r = rig();
			r.set("pending", { request: REQUEST });
			await until(() => text(r).includes("wants to pair"));
			press(r.pair.view, key);
			expect(r.outcomes).toEqual([{ kind: "closed", status: "pending" }]);
			expect(r.calls).toEqual([`cancel ${OFFER.id}`]);
			r.pair.dispose();
			expect(r.calls).toEqual([`cancel ${OFFER.id}`]);
		}
	});

	test("closing after pairing is not a cancel", async () => {
		const r = rig({ lingerMs: 10_000 });
		r.set("paired", { device: { id: "d1", name: "laptop" } });
		await until(() => text(r).includes("paired laptop"));
		press(r.pair.view, "q");
		expect(r.outcomes).toEqual([{ kind: "paired", name: "laptop" }]);
		expect(r.calls).toEqual([]);
	});

	test("a host that drops the overlay without closing it still cancels the offer", () => {
		const r = rig();
		r.pair.dispose();
		expect(r.calls).toEqual([`cancel ${OFFER.id}`]);
		r.pair.dispose();
		expect(r.calls).toHaveLength(1);
	});

	test("polling stops once the offer is over, and a failing poll shows the error and keeps trying", async () => {
		const r = rig();
		r.fail("service unreachable");
		await until(() => text(r).includes("! service unreachable"));
		r.fail(undefined);
		r.set("expired");
		await until(() => text(r).includes("expired"));
		expect(text(r)).not.toContain("! service unreachable");
		expect(text(r)).toContain("esc close");
		const before = r.polls();
		// Absence cannot be awaited: several poll intervals (5 ms each) must pass for "no more polling" to mean anything.
		await Bun.sleep(40);
		expect(r.polls()).toBe(before);
	});

	test("the countdown follows the clock", async () => {
		let now = Date.parse(OFFER.expiresAt) - 90_000;
		const r = rig({ now: () => now });
		await until(() => text(r).includes("expires in 1:30"));
		now += 31_000;
		await until(() => text(r).includes("expires in 0:59"));
	});

	test("as nodes: a sheet headed `pair a device` with the code, the status, the copy note and how to continue, and no QR block", async () => {
		const r = rig();
		await until(() => r.copies.length > 0);
		const root = tree(r.pair.view);
		expect(root.k).toBe("overlay");
		expect(root.p).toMatchObject({ role: "omp.cloud.pair", modal: true, head: "☁ pair a device" });
		expect(walk(root).some(n => n.k === "spinner")).toBe(true);
		expect(walk(root).some(n => n.k === "button" && n.p?.role === "omp.btn")).toBe(true);
		const json = JSON.stringify(root);
		expect(json).toContain(CODE);
		expect(json).toContain("waiting for a device");
		expect(json).toContain("code sent to your clipboard; if pasting fails, copy the code above");
		expect(json).toContain("on the other machine: /cloud connect, then paste it");
		expect(json).not.toMatch(/[▀▄█]/);
		expect(walk(root).filter(n => n.k === "code")).toEqual([]);
	});

	test("clicking Copy code, Approve, Decline and Close buttons triggers the corresponding actions", async () => {
		const r = rig();
		await until(() => r.copies.length > 0);
		r.pair.view.handlers.onAction?.("copy", { type: "action", key: "", act: "copy", mods: [] });
		expect(r.copies).toHaveLength(2);

		r.set("pending", { request: REQUEST });
		await until(() => text(r).includes("wants to pair"));
		expect(walk(tree(r.pair.view)).some(n => n.k === "kv")).toBe(true);
		r.pair.view.handlers.onAction?.("threads", { type: "action", key: "", act: "threads", mods: [] });
		await until(() => r.calls.length > 0);
		expect(r.calls).toEqual([`approve ${OFFER.id} threads`]);

		r.pair.view.handlers.onAction?.("close", { type: "action", key: "", act: "close", mods: [] });
		expect(r.outcomes).toHaveLength(1);
	});

	test("the code run wraps by character and is monospace", () => {
		const r = rig();
		const run = walk(tree(r.pair.view)).find(n => JSON.stringify(n.p?.spans ?? null).includes(CODE));
		expect(run?.p?.wrap).toBe("char");
		expect(JSON.stringify(run?.p?.spans)).toContain("mono");
	});

	test("what the view holds is the same until a poll answers, then rebuilt", async () => {
		const r = rig({ pollMs: 20 });
		await until(() => r.polls() > 0);
		const first = r.pair.view.children();
		expect(r.pair.view.children()).toBe(first);
		await until(() => r.pair.view.children() !== first);
	});
});

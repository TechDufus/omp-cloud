import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { setNativeRenderingForTest, type UiNode } from "@oh-my-pi/pi-tui";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import type { CloudConfig, Connection, KnownCloud } from "../src/config";
import { StatusSheet, statusPlainLines, type CloudStatusData, type StatusSheetAction } from "../src/status-sheet";
import type { Capacity } from "../src/types";
import { Cloud } from "../src/verbs";
import { whoami } from "./builders";
import { cloudEnv, fakeHost, fakePi } from "./fakes";
import { cleanup, FAST_RETRY } from "./helpers";
import { press } from "./overlay";
import { paint, tree, walk } from "./ui-tree";

afterEach(async () => {
	setNativeRenderingForTest(false);
	await cleanup();
});

const BASE_CFG: CloudConfig = {
	url: "http://127.0.0.1:8080",
	personalUrl: "http://127.0.0.1:8080",
	personalToken: "tok",
	urlFrom: "personal",
	token: "tok",
	tokenFrom: "personal",
	ignored: [],
	excludeExtensions: [],
	secretFiles: [],
	secretEnv: [],
	policy: {},
	setup: undefined,
	use: undefined,
	deliver: "tray",
	deliverFrom: undefined,
	personalFile: "/home/dev/.config/omp-cloud/config.yml",
	repoFile: undefined,
	warnings: [],
	home: "/home/dev",
	connectionFile: "/home/dev/.config/omp-cloud/connection.json",
};

const BASE_CONN: Connection = {
	url: "http://127.0.0.1:8080",
	token: "tok",
	source: "personal",
	paired: undefined,
	ignoredToken: undefined,
	unauthorizedHint: "",
};

const CAPACITY: Capacity = {
	available: true,
	problem: "",
	fix: "",
	machines: { total: 2, ready: 2 },
	vcpus: { allocated: 8, total: 32 },
	memoryMB: { allocated: 16384, total: 65536 },
	diskFreeMB: 50000,
	vms: { cluster: 5, cloud: { running: 4, paused: 1, limit: 32 }, size: { vcpus: 2, memoryMB: 2048 } },
	cluster: { accepting: false, address: "", joinCommand: "", versionSkew: false },
};

const actEvent = (act: string) => ({ type: "action" as const, key: "", act, mods: [] as const });

function makeData(over: Partial<CloudStatusData> = {}): CloudStatusData {
	return {
		cfg: BASE_CFG,
		conn: BASE_CONN,
		who: whoami({
			user: "dev",
			service: { version: "0.10.0", api: 7, name: "home" },
			modelPatterns: ["anthropic/*", "openai/*"],
			defaultModel: "anthropic/claude-sonnet-5-5",
			update: { state: "idle", available: null, mode: "notify" },
		}),
		capacity: CAPACITY,
		known: [{ source: "personal", url: "http://127.0.0.1:8080", where: "url in ~/.config/omp-cloud/config.yml" }],
		chosen: false,
		sessionModel: "anthropic/claude-sonnet-5-5",
		thinking: "high",
		failure: "",
		...over,
	};
}

describe("StatusSheet", () => {
	test("renders a modal sheet in Tern with status badges, capacity meters, copyable URL, sections and no rows nodes", () => {
		setNativeRenderingForTest(true);
		const actions: (StatusSheetAction | undefined)[] = [];
		const copied: string[] = [];
		const sheet = new StatusSheet({
			initial: makeData(),
			load: async () => makeData(),
			copy: v => void copied.push(v),
			done: a => void actions.push(a),
		});
		const root = tree(sheet.view);
		expect(root.k).toBe("overlay");
		expect(root.p).toMatchObject({ role: "omp.overlay.cloudStatus", size: "md", anchor: "center", modal: true, head: "☁ omp-cloud · home" });
		const nodes = walk(root);
		expect(nodes.some(n => n.k === "rows" || n.k === "canvas")).toBe(false);
		expect(nodes.filter(n => n.k === "meter")).toHaveLength(3);
		expect(nodes.filter(n => n.k === "section").map(n => n.p?.head)).toEqual(["Service", "Capacity", "Connection", "Models"]);

		// Clicking copy-url copies the service URL without closing.
		sheet.view.handlers.onAction?.("copy-url", actEvent("copy-url"));
		expect(copied).toEqual(["http://127.0.0.1:8080"]);
		expect(actions).toEqual([]);

		// Action buttons emit hub/dashboard/close.
		sheet.view.handlers.onAction?.("dashboard", actEvent("dashboard"));
		expect(actions).toEqual(["dashboard"]);
		sheet.dispose();
	});

	test("shows version skew warning badge and Update button when an update is ready with full access", () => {
		setNativeRenderingForTest(true);
		const actions: (StatusSheetAction | undefined)[] = [];
		const sheet = new StatusSheet({
			initial: makeData({
				who: whoami({ service: { version: "0.10.0", api: 7, name: "home" }, update: { state: "ready", available: "0.11.0", mode: "notify" } }),
				capacity: { ...CAPACITY, cluster: { ...CAPACITY.cluster, versionSkew: true } },
			}),
			load: async () => makeData(),
			copy: () => {},
			done: a => void actions.push(a),
		});
		const json = JSON.stringify(tree(sheet.view));
		expect(json).toContain("vibemon versions differ");
		expect(json).toContain("update 0.11.0 ready");
		expect(json).toContain("Update 0.11.0");

		expect(press(sheet.view, "u")).toBe(true);
		expect(actions).toEqual(["update"]);
		sheet.dispose();
	});

	test("shows unreachable error banner cleanly and omits Hub/Dashboard buttons", () => {
		setNativeRenderingForTest(true);
		const actions: (StatusSheetAction | undefined)[] = [];
		const sheet = new StatusSheet({
			initial: makeData({ who: undefined, capacity: undefined, failure: "cannot reach http://127.0.0.1:8080: Connection refused" }),
			load: async () => makeData(),
			copy: () => {},
			done: a => void actions.push(a),
		});
		const json = JSON.stringify(tree(sheet.view));
		expect(json).toContain("unreachable");
		expect(json).toContain("Connection refused");
		expect(press(sheet.view, "h")).toBe(false);
		expect(press(sheet.view, "d")).toBe(false);
		expect(press(sheet.view, "escape")).toBe(true);
		expect(actions).toEqual([undefined]);
		sheet.dispose();
	});

	test("refresh reloads live data in place without closing the sheet", async () => {
		let calls = 0;
		const sheet = new StatusSheet({
			initial: makeData({ who: whoami({ service: { version: "0.10.0", api: 7, name: "before" } }) }),
			load: async () => {
				calls++;
				return makeData({ who: whoami({ service: { version: "0.10.1", api: 7, name: "after" } }) });
			},
			copy: () => {},
			done: () => {},
		});
		expect(paint(sheet.view, 100).join("\n")).toContain("0.10.0");
		await sheet.refresh();
		expect(calls).toBe(1);
		expect(paint(sheet.view, 100).join("\n")).toContain("0.10.1");
		sheet.dispose();
	});

	test("in a short plain terminal, scrolls body cleanly while keeping the Close action row on screen", () => {
		const known: KnownCloud[] = [
			{ source: "personal", url: "http://127.0.0.1:8080", where: "url in ~/.config/omp-cloud/config.yml" },
			{ source: "paired", url: "https://cloud.lan:8443", where: "paired device laptop, ~/.config/omp-cloud/connection.json" },
		];
		const sheet = new StatusSheet({
			initial: makeData({ known }),
			load: async () => makeData({ known }),
			copy: () => {},
			done: () => {},
			screen: { rows: () => 14, theme: PLAIN_THEME },
		});
		const lines = paint(sheet.view, 90);
		expect(lines.length).toBeLessThanOrEqual(14);
		expect(lines.join("\n")).toContain("Close");
		expect(lines.join("\n")).toContain("scroll");
		expect(press(sheet.view, "down")).toBe(true);
		sheet.dispose();
	});

	test("statusPlainLines matches non-TUI output and marks ok/error accurately", () => {
		const ok = statusPlainLines(makeData());
		expect(ok.ok).toBe(true);
		expect(ok.lines[0]).toBe("☁ omp-cloud · home · omp-cloud 0.10.0");
		expect(ok.lines.join("\n")).toContain("capacity: 32 vCPU (8 allocated)");

		const bad = statusPlainLines(makeData({ who: undefined, capacity: undefined, failure: "connection refused" }));
		expect(bad.ok).toBe(false);
		expect(bad.lines.at(-1)).toBe("  connection refused");
	});
});

describe("/cloud status in TUI vs non-TUI", () => {
	let server: Bun.Server<undefined>;
	let origin = "";
	let dashboardRequested = 0;

	beforeAll(() => {
		server = Bun.serve({
			port: 0,
			fetch: req => {
				const url = new URL(req.url);
				if (url.pathname === "/api/v1/whoami") {
					return Response.json(whoami({ user: "dev", service: { version: "0.10.0", api: 7, name: "home" } }));
				}
				if (req.method === "POST" && url.pathname === "/api/v1/dashboard/links") {
					dashboardRequested++;
					return Response.json({ url: "http://127.0.0.1:8081/#c0de", expiresAt: "2026-10-20T00:01:00.000Z" }, { status: 201 });
				}
				return Response.json({ error: "not found" }, { status: 404 });
			},
		});
		origin = `http://127.0.0.1:${server.port}`;
	});
	afterAll(() => server.stop(true));

	test("in TUI with overlays it opens StatusSheet instead of a toast, and honors returned actions", async () => {
		dashboardRequested = 0;
		const env = await cloudEnv(`url: ${origin}\ntoken: tok\n`);
		let mounted: UiNode | undefined;
		const ternOpened: string[] = [];
		const host = fakeHost({
			cwd: tmpdir(),
			mode: "tui",
			custom: async <T,>(factory: Parameters<NonNullable<typeof host.host.ui.custom>>[0], opts?: { overlay?: boolean }): Promise<T> => {
				expect(opts?.overlay).toBe(true);
				const { promise, resolve } = Promise.withResolvers<T>();
				const view = (await factory(
					{ size: () => ({ rows: 40, columns: 100 }), requestRender: () => {} } as never,
					PLAIN_THEME as never,
					{} as never,
					resolve as never,
				)) as UiNode;
				mounted = view;
				view.handlers.onAction?.("dashboard", actEvent("dashboard"));
				return promise;
			},
		});
		const pi = fakePi();
		const cloud = new Cloud(pi.pi, "/own", env, undefined, undefined, undefined, FAST_RETRY, {
			openTern: async url => {
				ternOpened.push(url);
				return { disconnect: () => {} };
			},
		});
		await cloud.handle("status", { ...host.host, switchSession: async () => ({ cancelled: false }) });

		expect(mounted?.kind).toBe("overlay");
		expect(host.notes).toEqual([]);
		expect(dashboardRequested).toBe(1);
		expect(ternOpened).toEqual(["http://127.0.0.1:8081/#c0de"]);
		expect(pi.sent).toHaveLength(1);
		expect(pi.sent[0]?.message.details).toMatchObject({ kind: "dashboard" });
	});

	test("in TUI without overlay support it posts a persistent card instead of a transient toast", async () => {
		const env = await cloudEnv(`url: ${origin}\ntoken: tok\n`);
		const host = fakeHost({ cwd: tmpdir(), mode: "tui" });
		const pi = fakePi();
		await new Cloud(pi.pi, "/own", env, undefined, undefined, undefined, FAST_RETRY).handle("status", { ...host.host, switchSession: async () => ({ cancelled: false }) });

		expect(host.notes).toEqual([]);
		expect(pi.sent).toHaveLength(1);
		expect(pi.sent[0]?.message.details).toMatchObject({ kind: "notice", title: "☁ omp-cloud · home · omp-cloud 0.10.0" });
	});
});

import { afterEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { setNativeRenderingForTest, type UiNode } from "@oh-my-pi/pi-tui";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { VERBS } from "../src/commands";
import { HELP_GROUPS, HelpSheet } from "../src/help-sheet";
import { Cloud } from "../src/verbs";
import { cloudEnv, fakeHost, fakePi } from "./fakes";
import { cleanup } from "./helpers";
import { press } from "./overlay";
import { paint, tree, walk } from "./ui-tree";

afterEach(async () => {
	setNativeRenderingForTest(false);
	await cleanup();
});

describe("HelpSheet", () => {
	test("HELP_GROUPS covers every /cloud verb exactly once", () => {
		const listed = HELP_GROUPS.flatMap(g => g.rows.map(r => r.verb));
		expect(new Set(listed).size).toBe(listed.length);
		expect([...listed].sort()).toEqual([...VERBS].sort());
	});

	test("renders a modal sheet with grouped omp.hotkeys sections and tables, and no rows nodes in Tern", () => {
		setNativeRenderingForTest(true);
		let closed = 0;
		const sheet = new HelpSheet({ done: () => void closed++ });
		const root = tree(sheet.view);
		expect(root.k).toBe("overlay");
		expect(root.p).toMatchObject({ role: "omp.overlay.cloudHelp", size: "lg", anchor: "center", modal: true, head: "☁ /cloud commands" });
		const nodes = walk(root);
		expect(nodes.some(n => n.k === "rows" || n.k === "canvas")).toBe(false);
		expect(nodes.filter(n => n.k === "section" && n.p?.role === "omp.hotkeys.group")).toHaveLength(HELP_GROUPS.length);
		expect(nodes.filter(n => n.k === "table" && n.p?.role === "omp.hotkeys.table")).toHaveLength(HELP_GROUPS.length);

		expect(press(sheet.view, "escape")).toBe(true);
		expect(closed).toBe(1);
	});

	test("scrolls cleanly in a short plain terminal while keeping the Close button visible", () => {
		const sheet = new HelpSheet({ done: () => {}, screen: { rows: () => 14, theme: PLAIN_THEME } });
		const lines = paint(sheet.view, 90);
		expect(lines.length).toBeLessThanOrEqual(14);
		expect(lines.join("\n")).toContain("Close");
		expect(lines.join("\n")).toContain("scroll");
		expect(press(sheet.view, "pagedown")).toBe(true);
	});
});

describe("/cloud help", () => {
	test("opens HelpSheet in TUI with overlays without posting a message into the transcript", async () => {
		let mounted: UiNode | undefined;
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
				press(view, "escape");
				return promise;
			},
		});
		const pi = fakePi();
		await new Cloud(pi.pi, "/own", await cloudEnv()).handle("help", { ...host.host, switchSession: async () => ({ cancelled: false }) });

		expect(mounted?.kind).toBe("overlay");
		expect(pi.sent).toEqual([]);
		expect(host.notes).toEqual([]);
	});

	test("falls back to a structured table NoticeCard outside overlays", async () => {
		const host = fakeHost({ cwd: tmpdir() });
		const pi = fakePi();
		await new Cloud(pi.pi, "/own", await cloudEnv()).handle("help", { ...host.host, switchSession: async () => ({ cancelled: false }) });

		expect(pi.sent).toHaveLength(1);
		expect(pi.sent[0]?.message.details).toMatchObject({ kind: "notice", table: { cols: [{ id: "command" }, { id: "action" }] } });
	});
});

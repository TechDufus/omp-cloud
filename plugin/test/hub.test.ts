import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { cloudErrorFromStatus } from "../src/errors";
import type { FollowOptions } from "../src/events";
import { HubComponent, type HubApi, type HubResult } from "../src/hub";
import { Inbox } from "../src/inbox";
import type { ThreadDetail, ThreadSummary } from "../src/types";
import { detail, event, metrics, pending, summary, turn, whoami } from "./builders";
import { Feed } from "./feed";
import { until } from "./fakes";
import { press } from "./overlay";
import { byRole, paint, tree, walk, type Tree } from "./ui-tree";

const NOW = Date.parse("2026-01-01T00:05:00Z");

const A = "aaaaaak3x9fa";
const B = "bbbbbbab12cd";
const C = "cccccczz99yy";

const result = { branch: "omp-cloud/a", head: "0123456789", base: "main", filesChanged: 3, insertions: 12, deletions: 3, pushed: true, pushError: "", pushRef: "omp-cloud/a", updatedAt: "" };

const threads = [
	summary({
		id: A,
		title: "title of a",
		phase: "waiting",
		turns: 2,
		latest: { id: 2, state: "done", title: "Added Greet", reply: "line one", error: "", completedAt: "" },
		result,
		lastActivityAt: "2026-01-01T00:01:00Z",
		question: pending({ turn: 2, id: 1, text: "Which database?", header: "DB", options: [{ label: "postgres", description: "prod" }, { label: "sqlite", description: "" }], recommended: 0, remaining: 2 }),
	}),
	summary({ id: B, title: "title of b", phase: "working" }),
	summary({ id: C, title: "title of c" }),
];

/** What the API returns for a thread; tests override it per id. */
function detailOf(t: ThreadSummary): ThreadDetail {
	return detail({
		id: t.id,
		phase: t.phase,
		question: t.question,
		title: t.title,
		turns: [turn(1, { reply: "first reply" }), turn(2, { title: "Added Greet", reply: "line one\nline two" })],
	});
}

interface Made {
	hub: HubComponent;
	feed: Feed;
	results: (HubResult | undefined)[];
	calls: string[];
	inbox: Inbox;
}

async function make(list: ThreadSummary[], api: Partial<HubApi> = {}, followOptions: FollowOptions = { backoffMs: () => 1 }, pollMs?: number, inbox: Inbox = new Inbox(), serverHost?: string): Promise<Made> {
	const results: (HubResult | undefined)[] = [];
	const calls: string[] = [];
	const feed = new Feed();
	const full: HubApi = {
		whoami: async () => {
			calls.push("whoami");
			return whoami({ user: "dev", modelPatterns: ["anthropic/*", "openai-codex/*"], defaultModel: "anthropic/claude-sonnet-5-5", vms: { running: 1, paused: 2 }, threads: { starting: 0, working: 1, waiting: 1, idle: 3, failed: 0 } });
		},
		listThreads: async () => {
			calls.push("list");
			return list;
		},
		thread: async id => {
			calls.push(`thread ${id}`);
			const t = list.find(x => x.id === id);
			if (!t) throw cloudErrorFromStatus(404, "no such thread");
			return detailOf(t);
		},
		events: feed.source,
		...api,
	};
	const hub = new HubComponent({ api: full, done: r => void results.push(r), now: () => NOW, pollMs, followOptions, inbox, serverHost });
	await hub.refresh();
	return { hub, feed, results, calls, inbox };
}

/** What a plain terminal shows of the hub, one string per row. */
const rows = (hub: HubComponent, width = 130): string[] => paint(hub.view, width);
const shown = (hub: HubComponent, width = 130): string => rows(hub, width).join("\n");
const rowOf = (hub: HubComponent, needle: string, width = 130): string | undefined => rows(hub, width).find(r => r.includes(needle));

describe("HubComponent", () => {
	test("shows the cloud summary and the threads with id, turns, state, diff, phase and age, the selected one marked", async () => {
		const { hub } = await make(threads);
		const text = shown(hub);
		expect(text).toContain("☁ omp-cloud");
		expect(text).toContain("dev");
		expect(text).toMatch(/1 working\W+1 waiting\W+3 idle/);
		expect(text).not.toContain("0 failed");
		expect(text).toContain("runs anthropic, openai-codex");
		expect(text).toContain("threads run their session's model (fallback anthropic/claude-sonnet-5-5)");
		expect(text).not.toContain("default anthropic");
		expect(text).toContain("1 running · 2 paused");
		expect(rowOf(hub, "title of a")).toMatch(/❯ title of a\s+k3x9fa · t2 · done · \+12\/−3\s+question · 4m/);
		expect(rowOf(hub, "title of b")).toMatch(/ {3}title of b\s+ab12cd · t1\s+working/);
		expect(rowOf(hub, "title of c")).toMatch(/ {3}title of c\s+zz99yy · t1\s+idle/);
	});

	test("a plain terminal shows every key the hub takes: selection, each action and close", async () => {
		const { hub } = await make(threads);
		expect(rowOf(hub, "Select")).toMatch(/Select up down\s+\[ Open O \]\s+\[ Send S \]\s+\[ Answer A \]\s+\[ Pull P \]\s+\[ Resume R \]\s+\[ Stop X \]\s+\[ Delete D \]\s+\[ Close ⎋ \]/);
	});

	test("in a terminal shorter than the hub, the selected thread's detail gives way and the key row stays on screen", async () => {
		const long = (t: ThreadSummary): ThreadDetail => ({ ...detailOf(t), turns: [turn(1, { title: "Long", reply: Array.from({ length: 40 }, (_, i) => `paragraph ${i}\n`).join("\n") })] });
		const screen = { rows: () => 30, theme: PLAIN_THEME };
		const hub = new HubComponent({ api: { whoami: async () => whoami(), listThreads: async () => threads, thread: async id => long(threads.find(x => x.id === id) ?? threads[0]!), events: new Feed().source }, done: () => {}, now: () => NOW, inbox: new Inbox(), screen });
		await hub.refresh();
		const drawn = rows(hub);
		expect(drawn.length).toBeLessThanOrEqual(30);
		expect(drawn.join("\n")).toContain("… more of this thread: o opens it");
		expect(rowOf(hub, "Select")).toContain("Close ⎋");
		const tall = new HubComponent({ api: { whoami: async () => whoami(), listThreads: async () => threads, thread: async id => detailOf(threads.find(x => x.id === id) ?? threads[0]!), events: new Feed().source }, done: () => {}, now: () => NOW, inbox: new Inbox(), screen: { rows: () => 200, theme: PLAIN_THEME } });
		await tall.refresh();
		expect(shown(tall)).not.toContain("… more of this thread");
	});

	test("a cloud that runs no provider says how to add one", async () => {
		const { hub } = await make(threads, { whoami: async () => whoami({ modelPatterns: [] }) });
		expect(shown(hub, 200)).toContain("no providers · /cloud login <provider>");
	});

	test("on a threads-only device a cloud with no provider points at the server, not at /cloud login; a device with full access names /cloud login", async () => {
		const threadsOnly = whoami({ modelPatterns: [], device: { id: "d1", name: "laptop", access: "threads" } });
		const { hub } = await make(threads, { whoami: async () => threadsOnly }, undefined, undefined, undefined, "10.0.20.24");
		const text = shown(hub, 300);
		expect(text).toContain("no providers · log the server in: run omp-cloud login <provider> on 10.0.20.24");
		expect(text).not.toContain("/cloud login");

		const full = whoami({ modelPatterns: [], device: { id: "d1", name: "laptop", access: "full" } });
		const { hub: owner } = await make(threads, { whoami: async () => full }, undefined, undefined, undefined, "10.0.20.24");
		expect(shown(owner, 300)).toContain("no providers · /cloud login <provider>");
	});

	describe("an update of the service", () => {
		const ready = (over: Parameters<typeof whoami>[0] = {}) => whoami({ user: "dev", update: { state: "ready", available: "0.5.1", mode: "notify" }, ...over });

		test("the owner sees `update <v> ready` and the Update button; u closes the hub with the update action", async () => {
			const { hub, results } = await make(threads, { whoami: async () => ready() });
			const text = shown(hub);
			expect(text).toContain("update 0.5.1 ready");
			expect(text).toMatch(/Update U/);
			expect(press(hub.view, "u")).toBe(true);
			expect(results).toEqual([{ action: "update", thread: "", label: "" }]);
		});

		test("u works with no threads at all", async () => {
			const { hub, results } = await make([], { whoami: async () => ready() });
			press(hub.view, "u");
			expect(results).toEqual([{ action: "update", thread: "", label: "" }]);
		});

		test("a device sees nothing and u does nothing: only the owner installs", async () => {
			const { hub, results } = await make(threads, { whoami: async () => ready({ device: { id: "d1", name: "laptop", access: "threads" } }) });
			const text = shown(hub);
			expect(text).not.toContain("update 0.5.1");
			expect(text).not.toContain("Update");
			expect(press(hub.view, "u")).toBe(false);
			expect(results).toEqual([]);
		});

		test("a device with full access is the owner here: it sees the update and u installs it", async () => {
			const { hub, results } = await make(threads, { whoami: async () => ready({ device: { id: "d1", name: "laptop", access: "full" } }) });
			expect(shown(hub)).toContain("update 0.5.1 ready");
			press(hub.view, "u");
			expect(results).toEqual([{ action: "update", thread: "", label: "" }]);
		});

		test("an update that is only downloading, or a service that reports none, shows nothing and u does nothing", async () => {
			for (const update of [{ state: "downloading" as const, available: "0.5.1", mode: "notify" as const }, { state: "idle" as const, available: null, mode: "notify" as const }, null]) {
				const { hub, results } = await make(threads, { whoami: async () => whoami({ user: "dev", update }) });
				expect(shown(hub)).not.toContain("update");
				expect(press(hub.view, "u")).toBe(false);
				expect(results).toEqual([]);
			}
		});
	});

	test("shows the selected thread's pending question with its options and its latest reply", async () => {
		const { hub } = await make(threads);
		const text = shown(hub);
		expect(text).toContain("? DB: Which database? (+1 more)");
		expect(text).toContain("(•) postgres  recommended — prod");
		expect(text).toContain("(•) sqlite");
		expect(text).toContain("Latest — turn 2 done: Added Greet");
		expect(text).toContain("line one");
		expect(text).toContain("line two");
		for (const label of ["[ Open O ]", "[ Send S ]", "[ Answer A ]", "[ Pull P ]", "[ Resume R ]", "[ Stop X ]", "[ Delete D ]", "[ Close ⎋ ]"]) expect(text).toContain(label);
	});

	test("a failed thread shows its error", async () => {
		const failed = summary({ id: A, phase: "failed", error: "vm failed to boot" });
		const { hub } = await make([failed], { thread: async () => detail({ id: A, phase: "failed", error: "vm failed to boot", turns: [] }) });
		expect(shown(hub)).toContain("! vm failed to boot");
	});

	test("moving the selection loads the new thread's detail and clamps at both ends", async () => {
		const { hub, calls } = await make(threads);
		expect(press(hub.view, "down")).toBe(true);
		await hub.refresh();
		expect(hub.selected?.id).toBe(B);
		expect(calls).toContain(`thread ${B}`);
		expect(rowOf(hub, "title of b")).toContain("❯");
		expect(rowOf(hub, "title of a")).not.toContain("❯");
		press(hub.view, "k");
		expect(hub.selected?.id).toBe(A);
		press(hub.view, "up");
		expect(hub.selected?.id).toBe(A);
		press(hub.view, "j");
		press(hub.view, "j");
		press(hub.view, "down");
		expect(hub.selected?.id).toBe(C);
	});

	test("each action key closes the hub with the action and the selected thread", async () => {
		const keys: [string, HubResult["action"]][] = [
			["s", "send"],
			["a", "answer"],
			["x", "stop"],
			["p", "pull"],
			["r", "resume"],
			["d", "delete"],
			["o", "open"],
		];
		for (const [key, action] of keys) {
			const { hub, results } = await make(threads);
			press(hub.view, "j");
			expect(press(hub.view, key)).toBe(true);
			expect(results).toEqual([{ action, thread: B, label: `title of b · ${B}` }]);
		}
	});

	test("the header counts unread entries and rows carry them; opening a thread's detail marks its entries read", async () => {
		const inbox = new Inbox();
		const at = Date.parse("2026-01-01T00:04:00Z");
		inbox.add({ thread: A, turn: 2, kind: "result", label: "title of a", line: "line one", at });
		inbox.add({ thread: B, turn: 1, kind: "failure", label: "title of b", line: "boom", at });
		inbox.add({ thread: B, turn: 2, kind: "question", label: "title of b", line: "Which?", at });
		// The first thread's detail is on screen from the start: its entry is read at once.
		const { hub } = await make(threads, {}, undefined, undefined, inbox);
		expect(inbox.unreadFor(A)).toBe(0);
		expect(inbox.unread).toBe(2);
		expect(shown(hub)).toContain("2 unread");
		expect(rowOf(hub, "title of b")).toContain("2 new");
		expect(rowOf(hub, "title of a")).not.toContain("new");

		press(hub.view, "j");
		await hub.refresh();
		expect(inbox.unread).toBe(0);
		expect(shown(hub)).not.toContain("unread");
		expect(shown(hub)).not.toContain("new");
	});

	test("a change to the inbox is heard by its listeners: reading tells the status line", () => {
		const inbox = new Inbox();
		let heard = 0;
		inbox.onChange(() => void heard++);
		inbox.add({ thread: A, turn: 1, kind: "result", label: "x", line: "y", at: 0 });
		inbox.read(A);
		inbox.read(A);
		expect(heard).toBe(2);
	});

	test("entries of a thread the service no longer lists are dropped when the hub loads", async () => {
		const inbox = new Inbox();
		inbox.add({ thread: "gone-thread", turn: 1, kind: "result", label: "x", line: "y", at: 0 });
		inbox.add({ thread: B, turn: 1, kind: "result", label: "x", line: "y", at: 0 });
		await make(threads, {}, undefined, undefined, inbox);
		expect(inbox.entries.map(e => e.thread)).toEqual([B]);
	});

	test("a named thread leads its row with the name, and the result's label is name and id", async () => {
		const named = [summary({ id: A, name: "Fix greeting bug", title: "title of a", phase: "working" })];
		const { hub, results } = await make(named, { thread: async () => detail({ id: A, name: "Fix greeting bug", title: "title of a", phase: "working", turns: [], metrics: metrics({ requests: 3, tools: 5, context: { tokens: 1500, window: 0, at: "x" } }) }) });
		expect(rowOf(hub, "k3x9fa")).toMatch(/Fix greeting bug\s+k3x9fa · t1/);
		press(hub.view, "s");
		expect(results).toEqual([{ action: "send", thread: A, label: `Fix greeting bug · ${A}` }]);
	});

	test("an archived thread reads archived in the list", async () => {
		const archived = [summary({ id: A, title: "title of a", phase: "idle", archivedAt: "2026-02-01T00:00:00Z" })];
		const { hub } = await make(archived, { thread: async () => detail({ id: A, title: "title of a", phase: "idle", archivedAt: "2026-02-01T00:00:00Z", turns: [] }) });
		expect(rowOf(hub, "k3x9fa")).toMatch(/k3x9fa · t1.*archived/);
	});

	test("q, escape and ctrl+c close without an action; a key release does nothing", async () => {
		for (const key of ["q", "escape", "ctrl+c"]) {
			const { hub, results } = await make(threads);
			expect(press(hub.view, key)).toBe(true);
			expect(results).toEqual([undefined]);
		}
		const { hub, results } = await make(threads);
		expect(hub.view.handlers.onKey?.({ id: "q", kind: "release", raw: "q" })).toBe(false);
		expect(results).toEqual([]);
	});

	test("a key the hub has no use for is left to the host", async () => {
		const { hub, results } = await make(threads);
		expect(press(hub.view, "z")).toBe(false);
		expect(press(hub.view, "ctrl+x")).toBe(false);
		expect(results).toEqual([]);
	});

	test("closing the hub stops its polling and the stream it follows", async () => {
		const { hub, feed, calls } = await make(threads);
		const conn = feed.open(A);
		press(hub.view, "q");
		expect(conn?.aborted).toBe(true);
		const n = calls.length;
		await hub.refresh();
		expect(calls).toHaveLength(n);
	});

	test("with no threads the action keys do nothing and the hub says how to start", async () => {
		const { hub, results, feed } = await make([]);
		expect(press(hub.view, "s")).toBe(false);
		expect(press(hub.view, "d")).toBe(false);
		expect(results).toEqual([]);
		expect(feed.connections).toEqual([]);
		expect(shown(hub, 100)).toContain("no threads — hand off work with /cloud <task>");
	});

	test("an API failure is shown in the hub rather than thrown", async () => {
		const { hub } = await make(threads, {
			listThreads: async () => {
				throw new Error("connection refused");
			},
		});
		expect(shown(hub, 100)).toContain("! connection refused");
	});

	test("every row fits the width, however long the title", async () => {
		const { hub } = await make([summary({ id: A, title: "x".repeat(300) })]);
		for (const w of [40, 80]) {
			for (const row of rows(hub, w)) expect(visibleWidth(row)).toBeLessThanOrEqual(w);
		}
	});
});

describe("HubComponent following the selected thread", () => {
	test("follows the selected thread's event stream and shows its live events", async () => {
		const { hub, feed } = await make(threads);
		expect(feed.connections.map(c => c.id)).toEqual([A]);
		expect(feed.connections[0]?.opts.after).toBeUndefined();
		expect(shown(hub)).not.toContain("Live");

		feed.push(A, event(1, { kind: "tool", text: "read: a.go" }));
		await until(() => shown(hub).includes("read: a.go"));
		expect(shown(hub)).toContain("Live");
	});

	test("a plain event only repaints; a lifecycle event refetches the list and the thread", async () => {
		const { hub, feed, calls } = await make(threads);
		const base = calls.length;
		feed.push(A, event(1, { kind: "assistant", text: "thinking" }));
		await until(() => shown(hub).includes("assistant thinking"));
		expect(calls.slice(base)).toEqual([]);

		feed.push(A, event(2, { kind: "turn_done", text: "turn 2 done" }));
		await until(() => calls.includes("list") && calls.slice(base).includes(`thread ${A}`));
		expect(calls.slice(base)).toEqual(["list", `thread ${A}`]);
	});

	test("a lifecycle event brings in the thread's new state", async () => {
		let phase: ThreadSummary["phase"] = "working";
		let reply = "";
		const { hub, feed } = await make([summary({ id: A, phase: "working" })], {
			listThreads: async () => [summary({ id: A, phase })],
			thread: async () => detail({ id: A, phase, turns: [turn(1, { state: phase === "working" ? "running" : "done", reply })] }),
		});
		expect(shown(hub)).not.toContain("Latest");
		phase = "idle";
		reply = "all green";
		feed.push(A, event(1, { kind: "turn_done" }));
		await until(() => shown(hub).includes("all green"));
		expect(shown(hub)).toContain("Latest — turn 1 done");
	});

	test("moving the selection stops the previous stream and follows the new one", async () => {
		const { hub, feed } = await make(threads);
		const first = feed.open(A);
		feed.push(A, event(1, { kind: "tool", text: "bash: from a" }));
		await until(() => shown(hub).includes("bash: from a"));

		press(hub.view, "j");
		expect(first?.aborted).toBe(true);
		await hub.refresh();
		expect(feed.of(B)).toHaveLength(1);
		expect(shown(hub)).not.toContain("from a");
		expect(hub.selected?.id).toBe(B);

		feed.push(B, event(1, { kind: "tool", text: "bash: from b" }));
		await until(() => shown(hub).includes("bash: from b"));
		expect(feed.open(A)).toBeUndefined();
	});

	test("refreshing keeps following the same thread over one connection", async () => {
		const { hub, feed } = await make(threads);
		await hub.refresh();
		await hub.refresh();
		expect(feed.of(A)).toHaveLength(1);
		expect(feed.open(A)).toBeDefined();
	});

	test("a dropped stream resumes with the last seq handled and the live lines stay", async () => {
		const { hub, feed } = await make(threads);
		feed.push(A, event(1, { kind: "tool", text: "bash: one" }), event(2, { kind: "tool", text: "bash: two" }));
		await until(() => shown(hub).includes("bash: two"));
		feed.fail(A, new Error("reset"));
		await until(() => feed.of(A).length === 2);
		expect(feed.of(A)[1]?.opts.lastEventId).toBe(2);
		expect(feed.of(A)[1]?.opts.after).toBeUndefined();
		// the server replays what the hub already has: it shows once
		feed.push(A, event(2, { kind: "tool", text: "bash: two" }), event(3, { kind: "tool", text: "bash: three" }));
		await until(() => shown(hub).includes("bash: three"));
		expect(rows(hub).filter(l => l.includes("bash: two"))).toHaveLength(1);
	});

	test("a tool call's events and the usage of its request show as one line, not as raw JSON", async () => {
		const { hub, feed } = await make(threads);
		feed.push(
			A,
			event(1, { kind: "tool", text: "bash: bun test" }),
			event(2, { kind: "tool_start", text: JSON.stringify({ id: "c1", tool: "bash", intent: "bun test" }) }),
			event(3, { kind: "usage", text: JSON.stringify({ input: 5 }) }),
			event(4, { kind: "tool_end", text: JSON.stringify({ id: "c1", tool: "bash", ok: true, ms: 1200 }) }),
		);
		// The agent row of a settled thread carries its own ✓: wait for the tool's line.
		await until(() => shown(hub).includes("bash: bun test · ✓"));
		expect(rows(hub).filter(l => l.includes("bash: "))).toHaveLength(1);
		expect(rowOf(hub, "bash: ")).toContain("bash: bun test · ✓ · 1s");
		expect(shown(hub)).not.toContain("usage");
	});

	test("a stream the follower gives up on shows its error in the hub", async () => {
		const { hub, feed } = await make(threads);
		feed.fail(A, cloudErrorFromStatus(404, "no such thread"));
		await until(() => shown(hub).includes("! no such thread"));
		expect(feed.of(A)).toHaveLength(1);
	});

	test("dispose stops the stream; refresh after it does nothing", async () => {
		const { hub, feed, calls } = await make(threads);
		const conn = feed.open(A);
		hub.dispose();
		expect(conn?.aborted).toBe(true);
		const n = calls.length;
		await hub.refresh();
		expect(calls).toHaveLength(n);
		expect(feed.of(A)).toHaveLength(1);
	});
});

describe("HubComponent polling the list", () => {
	test("start() polls every pollMs until dispose", async () => {
		let lists = 0;
		const { hub } = await make(threads, { listThreads: async () => (lists++, threads) }, { backoffMs: () => 1 }, 10);
		const loaded = lists;
		hub.start();
		await until(() => lists >= loaded + 3);
		hub.dispose();
		const stopped = lists;
		await hub.refresh();
		expect(lists).toBe(stopped);
	});

	test("the cloud summary is refetched every fifth refresh, the list every time", async () => {
		const { hub, calls } = await make(threads);
		for (let n = 0; n < 5; n++) await hub.refresh();
		expect(calls.filter(c => c === "whoami")).toHaveLength(2);
		expect(calls.filter(c => c === "list")).toHaveLength(6);
	});

	test("a deleted selected thread moves the selection and the stream to the next one", async () => {
		let list = threads;
		const { hub, feed } = await make(threads, { listThreads: async () => list });
		const first = feed.open(A);
		list = threads.filter(t => t.id !== A);
		await hub.refresh();
		expect(first?.aborted).toBe(true);
		expect(hub.selected?.id).toBe(B);
		expect(feed.of(B)).toHaveLength(1);
	});
});

/** The click act of every button in the view. */
const buttons = (root: Tree): string[] =>
	walk(root).flatMap(n => {
		const actions = n.p?.actions;
		return n.p?.role === "omp.btn" && typeof actions === "object" && actions !== null && "click" in actions && typeof actions.click === "string" ? [actions.click] : [];
	});

const roles = (root: Tree): string[] => walk(root).flatMap(n => (typeof n.p?.role === "string" ? [n.p.role] : []));

/** An `action` event as the host sends it for a click on the button of `act`. */
const action = (act: string) => ({ type: "action" as const, key: `actions/${act}`, act, mods: [] });

describe("HubComponent as nodes", () => {
	test("is one modal sheet of its own, headed with the plugin's name, with native buttons and no rows node anywhere", async () => {
		const { hub } = await make(threads);
		const root = tree(hub.view);
		expect(root.k).toBe("overlay");
		expect(root.p).toMatchObject({ role: "omp.overlay.cloud", modal: true, head: "☁ omp-cloud" });
		expect(byRole(root, "omp.cloud.hub")).toBeDefined();
		expect(walk(root).filter(n => n.k === "button" && n.p?.role === "omp.btn").length).toBeGreaterThanOrEqual(8);
		expect(byRole(root, "omp.actions")?.p?.wrap).toBe(true);
		expect(walk(root).filter(n => n.k === "rows")).toEqual([]);
	});

	test("the threads are the items of a selectable list, in the tone of their state, with the selected one marked", async () => {
		const { hub } = await make(threads);
		const list = walk(tree(hub.view)).find(n => n.k === "list");
		expect(list?.p).toMatchObject({ selected: A, actions: { click: "select", dblclick: "activate" } });
		const items = list?.c ?? [];
		expect(items.map(i => i.key)).toEqual([A, B, C]);
		expect(items.map(i => i.p?.tone)).toEqual(["warning", "pending", "neutral"]);
		expect(items.every(i => i.k === "item" && i.p?.icon === "agent")).toBe(true);
		const first = items[0]?.p as { label: { t: string }[]; value: { t: string }[] };
		expect(first.label.map(s => s.t).join("")).toBe("title of a");
		expect(first.value.map(s => s.t).join("")).toContain("question");
	});

	test("the selected thread is drawn as omp draws a subagent, expanded, with its facts, question, options and latest reply as its body", async () => {
		const { hub } = await make(threads);
		const root = tree(hub.view);
		expect(roles(root)).toEqual(expect.arrayContaining(["omp.cloud.detail", "omp.cloud.facts", "omp.cloud.ask", "omp.cloud.latest"]));
		const agent = walk(byRole(root, "omp.cloud.detail") ?? root).find(n => n.k === "agent");
		expect(agent?.key).toBe(A);
		expect(agent?.p).toMatchObject({ agent: "cloud", collapsed: false });
		expect(walk(agent ?? root).some(n => n.p?.role === "omp.cloud.ask")).toBe(true);
		const text = JSON.stringify(root);
		expect(text).toContain("? DB: Which database? (+1 more)");
		expect(text).toContain("(•) postgres");
		expect(text).toContain("line one");
	});

	test("the summary of the cloud heads it: the user, the counts and the facts", async () => {
		const { hub } = await make(threads);
		const text = JSON.stringify(tree(hub.view));
		expect(text).toContain("anthropic, openai-codex");
		expect(text).toContain("1 running · 2 paused");
		expect(text).toContain("1 working");
		expect(text).toContain("1 waiting");
	});

	test("an error and the unread count show; an unlisted cloud is said, not thrown", async () => {
		const inbox = new Inbox();
		inbox.add({ thread: B, turn: 1, kind: "failure", label: "title of b", line: "boom", at: 0 });
		const { hub } = await make(threads, { listThreads: async () => { throw new Error("connection refused"); } }, undefined, undefined, inbox);
		const text = JSON.stringify(tree(hub.view));
		expect(text).toContain("! connection refused");
		expect(text).toContain("1 unread");
	});

	test("the buttons are the keys; with no thread only Close remains", async () => {
		const { hub } = await make(threads);
		expect(buttons(tree(hub.view))).toEqual(["open", "send", "answer", "pull", "resume", "stop", "delete", "close"]);
		const { hub: empty } = await make([]);
		expect(buttons(tree(empty.view))).toEqual(["close"]);
		expect(JSON.stringify(tree(empty.view))).toContain("no threads — hand off work with /cloud <task>");
	});

	test("an owner with an update ready gets the Update button and badge; a device does not", async () => {
		const ready = whoami({ user: "dev", update: { state: "ready", available: "0.5.1", mode: "notify" } });
		const { hub } = await make(threads, { whoami: async () => ready });
		expect(buttons(tree(hub.view))).toContain("update");
		expect(JSON.stringify(tree(hub.view))).toContain("update 0.5.1 ready");
		const { hub: device } = await make(threads, { whoami: async () => whoami({ user: "dev", update: { state: "ready", available: "0.5.1", mode: "notify" }, device: { id: "d1", name: "laptop", access: "threads" } }) });
		expect(buttons(tree(device.view))).not.toContain("update");
	});

	test("clicking a thread selects it and loads its detail; a double click opens it", async () => {
		const { hub, results, calls } = await make(threads);
		hub.view.handlers.onSelect?.(B, { type: "select", key: "threads", item: B });
		await hub.refresh();
		expect(hub.selected?.id).toBe(B);
		expect(calls).toContain(`thread ${B}`);
		expect(walk(tree(hub.view)).find(n => n.k === "list")?.p).toMatchObject({ selected: B });
		expect(results).toEqual([]);
		hub.view.handlers.onActivate?.(C, { type: "activate", key: "threads", item: C });
		expect(results).toEqual([{ action: "open", thread: C, label: `title of c · ${C}` }]);
	});

	test("an event for a thread the hub does not list is ignored", async () => {
		const { hub, results } = await make(threads);
		hub.view.handlers.onSelect?.("nothere", { type: "select", key: "threads", item: "nothere" });
		hub.view.handlers.onActivate?.("nothere", { type: "activate", key: "threads", item: "nothere" });
		expect(hub.selected?.id).toBe(A);
		expect(results).toEqual([]);
	});

	test("each button runs what its key runs, and Close is Esc", async () => {
		for (const act of ["send", "answer", "stop", "pull", "resume", "delete", "open"] as const) {
			const { hub, results } = await make(threads);
			press(hub.view, "j");
			hub.view.handlers.onAction?.(act, action(act));
			expect(results).toEqual([{ action: act, thread: B, label: `title of b · ${B}` }]);
		}
		const { hub, results } = await make(threads);
		hub.view.handlers.onAction?.("close", action("close"));
		expect(results).toEqual([undefined]);
	});

	test("Update runs only for an owner with one ready; an unknown act and a button with no thread do nothing", async () => {
		const ready = whoami({ user: "dev", update: { state: "ready", available: "0.5.1", mode: "notify" } });
		const { hub, results } = await make(threads, { whoami: async () => ready });
		hub.view.handlers.onAction?.("update", action("update"));
		expect(results).toEqual([{ action: "update", thread: "", label: "" }]);
		const { hub: none, results: noneResults } = await make(threads);
		none.view.handlers.onAction?.("update", action("update"));
		none.view.handlers.onAction?.("explode", action("explode"));
		const { hub: empty, results: emptyResults } = await make([]);
		empty.view.handlers.onAction?.("send", action("send"));
		expect([noneResults, emptyResults]).toEqual([[], []]);
	});

	test("what the view holds is the same until something changes, then rebuilt", async () => {
		const { hub, feed } = await make(threads);
		const first = hub.view.children();
		expect(hub.view.children()).toBe(first);
		feed.push(A, event(1, { kind: "tool", text: "read: a.go" }));
		await until(() => hub.view.children() !== first);
		expect(JSON.stringify(tree(hub.view))).toContain("read: a.go");
		expect(walk(tree(hub.view)).filter(n => n.k === "rows")).toEqual([]);
	});
});

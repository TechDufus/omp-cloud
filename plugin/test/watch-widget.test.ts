import { describe, expect, test } from "bun:test";
import type { ExtensionUiHost } from "@oh-my-pi/pi-coding-agent";
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { PendingQuestion, ThreadDetail, ThreadEvent, ThreadPhase, ThreadTurn } from "../src/types";
import { rowSegments, Watcher, widgetLines, widgetModel, WIDGET_MAX_ROWS, type WatchApi, type WidgetThread } from "../src/watch";
import { detail as buildDetail, event, pending, turn } from "./builders";
import { Feed } from "./feed";
import { fakeHost, lastLines, until, type FakeHost } from "./fakes";
import { paint, tree, type Tree } from "./ui-tree";

const ID = "aaaaaak3x9fa";
const NOW = Date.parse("2026-01-01T00:05:00Z");

const running = (id: number, over: Partial<ThreadTurn> = {}): ThreadTurn => turn(id, { state: "running", startedAt: "2026-01-01T00:03:00Z", ...over });
const thread = (phase: ThreadPhase, turns: ThreadTurn[], events: ThreadEvent[] = [], over: Partial<ThreadDetail> = {}): WidgetThread => ({
	id: ID,
	detail: buildDetail({ id: ID, phase, turns, title: "Add Greet", ...over }),
	events,
});
const lines = (...threads: WidgetThread[]): string[] => widgetLines(widgetModel(threads), NOW);
const pq = (over: Partial<PendingQuestion> = {}): PendingQuestion => pending({ id: 1, turn: 1, text: "Which database?", remaining: 1, ...over });

describe("widget rows", () => {
	test("a running turn shows the short id, title, time since it started and the latest activity", () => {
		const events = [
			event(1, { kind: "turn_queued", text: "queued by owner" }),
			event(2, { kind: "turn_started", text: "started" }),
			event(3, { kind: "vm", text: "sandbox sbx-1 created" }),
			event(4, { kind: "vm", text: "omp started (pid 1227)" }),
			event(5, { kind: "tool", text: "read Reading project plan" }),
			event(6, { kind: "tool", text: "read Listing repo root" }),
			event(7, { kind: "tool", text: "read Reading build phases section" }),
		];
		const t = thread("working", [running(1, { startedAt: "2026-01-01T00:04:07Z" })], events, { title: "Summarize the plan" });
		expect(lines(t)).toEqual(["☁ k3x9fa · Summarize the plan · 53s · read: Reading build phases section"]);

		// The reply's first line replaces it; the lifecycle events around it never show.
		const reply = event(8, { kind: "assistant", text: "\nThe build has four phases.\n\n1. Skeleton and store\n2. Runner" });
		expect(lines({ ...t, events: [...events, reply, event(9, { kind: "turn_done", text: "Summarize the plan" })] })).toEqual([
			"☁ k3x9fa · Summarize the plan · 53s · The build has four phases.",
		]);
	});

	test("with no progress yet the activity is `working`; vm events read without the sandbox id or pid, unknown ones as they are", () => {
		expect(lines(thread("working", [running(1)], [event(1, { kind: "turn_started" })]))).toEqual(["☁ k3x9fa · Add Greet · 2m00s · working"]);
		const vm = (text: string): string => lines(thread("working", [running(1)], [event(1, { kind: "vm", text })]))[0] ?? "";
		expect(vm("sandbox io53kkthryryqs4p22k1i created")).toEndWith(" · preparing the VM");
		expect(vm("omp started (pid 1227)")).toEndWith(" · omp started");
		expect(vm("resumed")).toEndWith(" · VM resumed");
		expect(vm("paused")).toEndWith(" · VM paused");
		expect(vm("building the omp 18.12.3 VM template")).toEndWith(" · building the omp 18.12.3 VM template");
		expect(vm("omp restarted")).toEndWith(" · omp restarted");
	});

	test("activity comes from the current turn only; events of no turn count, events of other turns never", () => {
		const events = [
			event(1, { kind: "tool", turn: 1, text: "bash old turn" }),
			event(2, { kind: "notice", turn: null, text: "template ready" }),
			event(3, { kind: "tool", turn: 3, text: "bash a later turn" }),
		];
		const t = thread("working", [turn(1), running(2)], events);
		expect(lines(t)[0]?.endsWith("· template ready")).toBe(true);
		expect(lines({ ...t, events: events.slice(0, 1) })[0]?.endsWith("· working")).toBe(true);
	});

	test("a tool shows `tool: rest`, an assistant its first non-empty line, long text is cut, a tool without arguments is just its name", () => {
		const row = (e: ThreadEvent): string => lines(thread("working", [running(1)], [e]))[0] ?? "";
		expect(row(event(1, { kind: "tool", text: "grep  Searching   for\nusages" }))).toEndWith("· grep: Searching for usages");
		expect(row(event(1, { kind: "assistant", text: "\n  \nFirst line\nsecond" }))).toEndWith("· First line");
		expect(row(event(1, { kind: "tool", text: "ls" }))).toEndWith("· ls");
		const long = row(event(1, { kind: "assistant", text: "word ".repeat(60) }));
		expect(long.length).toBeLessThan("☁ k3x9fa · Add Greet · 2m00s · ".length + 81);
		expect(long.endsWith("…")).toBe(true);
	});

	test("an empty assistant message does not hide the activity before it", () => {
		const events = [event(1, { kind: "tool", text: "read a.go" }), event(2, { kind: "assistant", text: "  \n" })];
		expect(lines(thread("working", [running(1)], events))[0]).toEndWith("· read: a.go");
	});

	test("a tool error is told apart by its colour and keeps its text", () => {
		const toneOf = (e: ThreadEvent): string | undefined => {
			const row = widgetModel([thread("working", [running(1)], [e])]).rows[0];
			return row && rowSegments(row, NOW).find(s => s[1] === e.text)?.[0];
		};
		expect(toneOf(event(1, { kind: "tool_error", text: "read: ENOENT a.go" }))).toBe("error");
		expect(toneOf(event(1, { kind: "notice", text: "template ready" }))).toBe("muted");
	});

	test("elapsed counts from the running turn's start, not its queueing or the thread's creation", () => {
		const t = thread("working", [running(1, { queuedAt: "2026-01-01T00:00:30Z", startedAt: "2026-01-01T00:02:30Z" })]);
		expect(lines(t)[0]).toContain(" · 2m30s · ");
		// A start that cannot be parsed falls back to the queueing, then to the thread's creation.
		expect(lines(thread("working", [running(1, { startedAt: "", queuedAt: "2026-01-01T00:04:00Z" })]))[0]).toContain(" · 1m00s · ");
		expect(lines(thread("working", [running(1, { startedAt: "", queuedAt: "" })], [], { createdAt: "2026-01-01T00:00:00Z" }))[0]).toContain(" · 5m00s · ");
	});

	test("the turn number shows only after the first turn", () => {
		expect(lines(thread("working", [running(1)]))[0]).not.toContain("turn");
		expect(lines(thread("working", [turn(1), running(2)]))[0]).toBe("☁ k3x9fa · Add Greet · 2m00s · turn 2 · working");
	});

	test("a thread whose first turn has not started prepares the VM until a vm event arrives; a queued turn says so", () => {
		const queued = turn(1, { state: "queued", startedAt: "", queuedAt: "2026-01-01T00:04:00Z" });
		expect(lines(thread("starting", [queued]))).toEqual(["☁ k3x9fa · Add Greet · 1m00s · preparing the VM"]);
		const vm = event(1, { kind: "vm", text: "building the omp 18.12.3 VM template" });
		expect(lines(thread("starting", [queued], [vm]))).toEqual(["☁ k3x9fa · Add Greet · 1m00s · building the omp 18.12.3 VM template"]);
		expect(lines(thread("idle", [turn(1), turn(2, { state: "queued", startedAt: "", queuedAt: "2026-01-01T00:04:30Z" })]))).toEqual([
			"☁ k3x9fa · Add Greet · 30s · turn 2 · queued",
		]);
	});

	test("a waiting row shows the first line of the question, how many more wait, and how to answer", () => {
		const t = (q: PendingQuestion) => thread("waiting", [running(1)], [event(1, { kind: "tool", text: "read a.go" })], { question: q });
		expect(lines(t(pq({ text: "\nWhich database?\nsqlite or postgres" })))).toEqual(["☁ k3x9fa · Add Greet · asks: Which database? · /cloud answer k3x9fa"]);
		expect(lines(t(pq({ remaining: 3 })))[0]).toBe("☁ k3x9fa · Add Greet · asks: Which database? (+2 more) · /cloud answer k3x9fa");
		expect(lines(t(pq({ text: "x".repeat(300) })))[0]).toContain(`asks: ${"x".repeat(99)}… · `);
	});

	test("long titles are cut to 40 characters", () => {
		expect(lines(thread("working", [running(1)], [], { title: "t".repeat(100) }))[0]).toContain(` · ${"t".repeat(39)}… · `);
	});

	test("only active threads get a row; past three they fold into one overflow row", () => {
		const active = (n: number): WidgetThread => ({ ...thread("working", [running(1)], [], { title: `job ${n}` }), id: `aaaaaa00000${n}` });
		const idle: WidgetThread = { ...thread("idle", [turn(1)]), id: "aaaaaa000099" };
		const out = lines(active(1), idle, active(2), active(3), active(4), active(5));
		expect(out).toHaveLength(WIDGET_MAX_ROWS + 1);
		expect(out.slice(0, 3).map(l => l.split(" · ")[1])).toEqual(["job 1", "job 2", "job 3"]);
		expect(out[3]).toBe("+2 more · /cloud");
		expect(lines(active(1), active(2), active(3))).toHaveLength(3);
		expect(lines(idle)).toEqual([]);
	});

	test("a thread waiting on the user is never folded into the overflow: waiting rows come first", () => {
		const active = (n: number): WidgetThread => ({ ...thread("working", [running(1)], [], { title: `job ${n}` }), id: `aaaaaa00000${n}` });
		const asking: WidgetThread = { ...thread("waiting", [running(1)], [], { title: "needs you", question: pq() }), id: "aaaaaa000009" };
		const out = lines(active(1), active(2), active(3), asking);
		expect(out[0]).toBe("☁ 000009 · needs you · asks: Which database? · /cloud answer 000009");
		expect(out.at(-1)).toBe("+1 more · /cloud");
	});
});

// ---------------------------------------------------------------------------
// The watcher
// ---------------------------------------------------------------------------

const working = (): ThreadDetail => buildDetail({ id: ID, phase: "working", title: "Add Greet", turns: [running(1)] });
const idle = (): ThreadDetail => buildDetail({ id: ID, phase: "idle", title: "Add Greet", turns: [turn(1, { title: "Added", reply: "Done." })] });
const waiting = (q: PendingQuestion): ThreadDetail => buildDetail({ id: ID, phase: "waiting", title: "Add Greet", turns: [running(1)], question: q });

interface Made {
	f: FakeHost;
	feed: Feed;
	w: Watcher;
	fetched: () => number;
	/** The detail the API answers with, per thread. */
	set(d: ThreadDetail): void;
}

function make(initial: ThreadDetail[], opts: { mode?: string; now?: () => number } = {}): Made {
	const f = fakeHost({ mode: opts.mode });
	const feed = new Feed();
	const details = new Map(initial.map(d => [d.id, d]));
	let n = 0;
	const api: WatchApi = {
		thread: async id => {
			n++;
			const d = details.get(id);
			if (!d) throw new Error(`no thread ${id}`);
			return d;
		},
		events: feed.source,
	};
	const w = new Watcher(f.host, api, undefined, { backoffMs: () => 1 }, { now: opts.now ?? (() => NOW) });
	return { f, feed, w, fetched: () => n, set: d => void details.set(d.id, d) };
}

describe("the widget in a host without a TUI", () => {
	test("watching shows a row; progress updates it without a refetch; identical lines are not set twice", async () => {
		const { f, feed, w, fetched } = make([working()]);
		await w.watch(ID);
		expect(f.widgets).toEqual([["☁ k3x9fa · Add Greet · 2m00s · working"]]);

		feed.push(ID, event(1, { kind: "tool", text: "read Reading project plan" }));
		await until(() => f.widgets.length === 2);
		expect(lastLines(f)).toEqual(["☁ k3x9fa · Add Greet · 2m00s · read: Reading project plan"]);
		expect(fetched()).toBe(1);

		// Same text again, a kind the row ignores, and a turn that is not the current one: no widget call. The marker proves they were all processed.
		feed.push(ID, event(2, { kind: "tool", text: "read Reading project plan" }), event(3, { kind: "usage", text: "x" }), event(4, { kind: "tool", turn: 7, text: "bash other" }));
		feed.push(ID, event(5, { kind: "tool", text: "bash marker" }));
		await until(() => lastLines(f)?.[0]?.endsWith("· bash: marker") === true);
		expect(f.widgets).toHaveLength(3);
	});

	test("the widget goes the moment the last active thread finishes, and no timer is scheduled", async () => {
		const { f, feed, w, set } = make([working()]);
		await w.watch(ID);
		feed.push(ID, event(1, { kind: "tool", text: "read a.go" }));
		await until(() => f.widgets.length === 2);

		set(idle());
		feed.push(ID, event(2, { kind: "turn_done", text: "Added" }));
		await until(() => f.widgets.length === 3);
		expect(f.widgets.at(-1)).toBeUndefined();
		expect(f.timeouts).toEqual([]);
		// The reply is not in the widget at any point.
		expect(JSON.stringify(f.widgets)).not.toContain("Done.");
		expect(f.widgets).toHaveLength(3);
	});

	test("a waiting thread shows the question row, and the row is a working one again once answered", async () => {
		const { f, feed, w, set } = make([waiting(pq({ remaining: 2 }))]);
		await w.watch(ID);
		expect(lastLines(f)).toEqual(["☁ k3x9fa · Add Greet · asks: Which database? (+1 more) · /cloud answer k3x9fa"]);

		set(working());
		feed.push(ID, event(1, { kind: "question_answered" }));
		await until(() => lastLines(f)?.[0]?.endsWith("· working") === true);
	});

	test("one row per active thread; a finished one drops out and the widget stays for the rest", async () => {
		const other = (n: number): ThreadDetail => buildDetail({ id: `bbbbbb00000${n}`, phase: "working", title: `job ${n}`, turns: [running(1)] });
		const { f, feed, w, set } = make([working(), other(1), other(2), other(3)]);
		for (const id of [ID, "bbbbbb000001", "bbbbbb000002", "bbbbbb000003"]) await w.watch(id);
		expect(lastLines(f)).toHaveLength(WIDGET_MAX_ROWS + 1);
		expect(lastLines(f)?.at(-1)).toBe("+1 more · /cloud");

		set(buildDetail({ id: ID, phase: "idle", turns: [turn(1, { title: "x", reply: "y" })] }));
		feed.push(ID, event(1, { kind: "turn_done" }));
		await until(() => lastLines(f)?.length === 3);
		expect(lastLines(f)?.map(l => l.split(" · ")[1])).toEqual(["job 1", "job 2", "job 3"]);
		expect(w.watching).toEqual(["bbbbbb000001", "bbbbbb000002", "bbbbbb000003"]);
	});

	test("watching a thread that is not active leaves the widget alone and hands the thread back", async () => {
		const { f, w } = make([idle()]);
		expect((await w.watch(ID))?.id).toBe(ID);
		expect(f.widgets).toEqual([]);
		expect(f.notes).toEqual([]);
	});

	test("a session switch moves the widget to the new UI", async () => {
		const { f, w } = make([working()]);
		await w.watch(ID);
		const next = fakeHost();
		w.rebind(next.host);
		expect(lastLines(next)).toEqual(["☁ k3x9fa · Add Greet · 2m00s · working"]);
		// The same UI again is not set a second time.
		w.rebind(next.host);
		expect(next.widgets).toHaveLength(1);
		expect(f.widgets).toHaveLength(1);
	});
});

// ---------------------------------------------------------------------------
// The live widget in a TUI: one `agent` row per thread, repainted from a signal
// ---------------------------------------------------------------------------

interface TuiRig extends Made {
	/** `setWidget` calls with a factory. */
	mounts: () => number;
	/** What omp holds for the widget key: the root node its factory built, until it is replaced or cleared. */
	mounted: () => UiNode;
	/** The mounted widget as data. */
	view: () => Tree;
	/** The mounted widget as a plain terminal paints it, one string per row. */
	drawn: () => string[];
}

function tuiRig(initial: ThreadDetail[], now?: () => number): TuiRig {
	const made = make(initial, { mode: "tui", now });
	let mounts = 0;
	let mounted: UiNode | undefined;
	const ui = { requestRender: () => {}, size: () => ({ columns: 100, rows: 40 }), suspend: run => run() } satisfies ExtensionUiHost;
	// What omp does: replace or clear what the key held.
	made.f.host.ui.setWidget = (_key, content) => {
		made.f.widgets.push(content);
		mounted = undefined;
		if (typeof content === "function") {
			const built = content(ui, {} as never);
			if (typeof built !== "object" || built === null || !("kind" in built)) throw new Error("the widget factory builds one node");
			mounted = built as UiNode;
			mounts++;
		}
	};
	const root = (): UiNode => {
		if (!mounted) throw new Error("no widget is mounted");
		return mounted;
	};
	return { ...made, mounts: () => mounts, mounted: root, view: () => tree(root()), drawn: () => paint(root(), 100).filter(l => l.trim() !== "") };
}

/** The widget's rows as nodes. */
const rowsOf = (t: Tree): Tree[] => t.c ?? [];
const propsOf = (t: Tree | undefined): Record<string, unknown> => ({ ...t?.p });
const childTexts = (t: Tree | undefined): string[] => (t?.c ?? []).map(c => ((c.p?.spans as { t: string }[] | undefined) ?? []).map(s => s.t).join(""));

describe("the live widget as nodes", () => {
	test("a working row is an agent node with the thread's name, task, status, model, running tool and clocks", async () => {
		const r = tuiRig([working()]);
		await r.w.watch(ID);
		try {
			r.feed.push(ID, event(1, { kind: "tool", text: "read Reading project plan", at: "2026-01-01T00:04:30Z" }), event(2, { kind: "tool", text: "bash ls -la", at: "2026-01-01T00:04:40Z" }));
			await until(() => propsOf(rowsOf(r.view())[0]).tool !== null);
			const [row] = rowsOf(r.view());
			expect(row?.k).toBe("agent");
			expect(row?.key).toBe(ID);
			expect(row?.p).toMatchObject({ name: "k3x9fa", agent: "cloud", task: "Add Greet", status: "running", model: "anthropic/claude-sonnet-5-5", thinking: "thinkingHigh" });
			expect(row?.p?.tool).toEqual({ name: "bash", intent: "ls -la", age: 20_000 });
			expect(row?.p?.stats).toEqual({ tools: 2, age: 120_000 });
			expect(row?.p?.badges).toBeUndefined();
			// The running tool is the activity: nothing repeats it as a child.
			expect(row?.c).toBeUndefined();
		} finally {
			r.w.unwatch();
		}
	});

	test("time passing alone changes nothing, since the terminal counts the ages itself; a progress event repaints in place, with no remount", async () => {
		let t = NOW;
		const r = tuiRig([working()], () => t);
		await r.w.watch(ID);
		try {
			expect(propsOf(rowsOf(r.view())[0]).stats).toEqual({ age: 120_000 });
			t += 30_000;
			expect(propsOf(rowsOf(r.view())[0]).stats).toEqual({ age: 120_000 });

			r.feed.push(ID, event(1, { kind: "tool", text: "read Reading project plan", at: "2026-01-01T00:05:20Z" }));
			await until(() => propsOf(rowsOf(r.view())[0]).tool !== null);
			const [row] = rowsOf(r.view());
			expect(row?.p?.tool).toEqual({ name: "read", intent: "Reading project plan", age: 10_000 });
			expect(row?.p?.stats).toEqual({ tools: 1, age: 150_000 });
			expect(r.mounts()).toBe(1);
			expect(r.f.widgets).toHaveLength(1);
			expect(r.fetched()).toBe(1);

			// A reply is not a tool: the tool slot empties and the first line shows as the child.
			r.feed.push(ID, event(2, { kind: "assistant", text: "\nThe plan has four phases.\nmore" }));
			await until(() => propsOf(rowsOf(r.view())[0]).tool === null);
			expect(childTexts(rowsOf(r.view())[0])).toEqual(["The plan has four phases."]);
			expect(propsOf(rowsOf(r.view())[0]).stats).toMatchObject({ tools: 1 });
			expect(r.mounts()).toBe(1);
		} finally {
			r.w.unwatch();
		}
	});

	test("a failing tool is badged; a waiting row has the warning badge and the question as children, and neither remounts the widget", async () => {
		const r = tuiRig([working()]);
		await r.w.watch(ID);
		try {
			r.feed.push(ID, event(1, { kind: "tool_error", text: "read: ENOENT a.go" }));
			await until(() => propsOf(rowsOf(r.view())[0]).badges !== undefined);
			expect(propsOf(rowsOf(r.view())[0]).badges).toEqual([{ text: "tool failed", tone: "error" }]);

			r.set(waiting(pq({ text: "Which database?\nsqlite or postgres", remaining: 2 })));
			r.feed.push(ID, event(2, { kind: "question_asked" }));
			await until(() => JSON.stringify(propsOf(rowsOf(r.view())[0]).badges) === JSON.stringify([{ text: "waiting for you", tone: "warning" }]));
			const row = rowsOf(r.view())[0];
			expect(row?.p?.badges).toEqual([{ text: "waiting for you", tone: "warning" }]);
			expect(childTexts(row)).toEqual(["Which database?\nsqlite or postgres (+1 more)", "/cloud answer k3x9fa"]);
			expect((row?.c?.[0]?.p?.spans as { s?: string }[] | undefined)?.[0]?.s).toBe("warning");
			expect(r.mounts()).toBe(1);

			// Answered: a working row again (its latest activity is still the failed tool).
			r.set(working());
			r.feed.push(ID, event(3, { kind: "question_answered" }));
			await until(() => JSON.stringify(propsOf(rowsOf(r.view())[0]).badges) === JSON.stringify([{ text: "tool failed", tone: "error" }]));
			expect(r.mounts()).toBe(1);
		} finally {
			r.w.unwatch();
		}
	});

	test("a thread still starting is pending and shows its vm activity as the child; a queued turn is pending too", async () => {
		const queued = turn(1, { state: "queued", startedAt: "", queuedAt: "2026-01-01T00:04:00Z" });
		const starting = buildDetail({ id: ID, phase: "starting", title: "Add Greet", turns: [queued] });
		const r = tuiRig([starting]);
		await r.w.watch(ID);
		try {
			expect(propsOf(rowsOf(r.view())[0])).toMatchObject({ status: "pending", stats: { age: 60_000 } });
			expect(childTexts(rowsOf(r.view())[0])).toEqual(["preparing the VM"]);
			r.feed.push(ID, event(1, { kind: "vm", turn: null, text: "building the omp 18.12.3 VM template" }));
			await until(() => childTexts(rowsOf(r.view())[0])[0] === "building the omp 18.12.3 VM template");
			expect(propsOf(rowsOf(r.view())[0]).status).toBe("pending");
		} finally {
			r.w.unwatch();
		}
	});

	test("rows beyond the cap draw as one muted line; the widget is cleared when the last thread finishes", async () => {
		const ids = ["bbbbbb000001", "bbbbbb000002", "bbbbbb000003", ID];
		const all = ids.map(id => buildDetail({ id, phase: "working", title: `job ${id.slice(-1)}`, turns: [running(1)] }));
		const r = tuiRig(all);
		for (const id of ids) await r.w.watch(id);
		try {
			const rows = rowsOf(r.view());
			expect(rows.map(row => row.k)).toEqual(["agent", "agent", "agent", "text"]);
			expect(rows.at(-1)?.p?.spans).toEqual([{ t: "+1 more · /cloud", s: "muted" }]);
			// One mount for the whole run: the later watches repaint it.
			expect(r.mounts()).toBe(1);

			for (const d of all) {
				r.set(buildDetail({ id: d.id, phase: "idle", turns: [turn(1, { title: "x", reply: "y" })] }));
				r.feed.push(d.id, event(1, { kind: "turn_done" }));
			}
			await until(() => r.f.widgets.at(-1) === undefined);
			expect(r.f.timeouts).toEqual([]);
			expect(r.w.watching).toEqual([]);
		} finally {
			r.w.unwatch();
		}
	});

	test("unwatch clears the widget", async () => {
		const r = tuiRig([working()]);
		await r.w.watch(ID);
		expect(r.mounts()).toBe(1);
		r.w.unwatch();
		expect(r.f.widgets.at(-1)).toBeUndefined();
	});
});

describe("the live widget in a plain terminal", () => {
	test("each row is painted with its name, task, activity and age, and a progress event repaints it", async () => {
		const r = tuiRig([working()]);
		await r.w.watch(ID);
		try {
			expect(r.drawn()).toHaveLength(1);
			expect(r.drawn()[0]).toContain("k3x9fa");
			expect(r.drawn()[0]).toContain("Add Greet");
			expect(r.drawn()[0]).toContain("2m 0s");

			r.feed.push(ID, event(1, { kind: "tool", text: "read Reading project plan" }));
			await until(() => r.drawn()[0]?.includes("read: Reading project plan") === true);
			expect(r.mounts()).toBe(1);

			r.set(waiting(pq()));
			r.feed.push(ID, event(2, { kind: "question_asked" }));
			await until(() => r.drawn().some(l => l.includes("/cloud answer k3x9fa")));
			expect(r.drawn().join("\n")).toContain("Which database?");
			expect(r.drawn().join("\n")).toContain("waiting for you");
		} finally {
			r.w.unwatch();
		}
	});

	test("rows beyond the cap draw as one line, stacked with no blank row between them", async () => {
		const ids = ["bbbbbb000001", "bbbbbb000002", "bbbbbb000003", ID];
		const r = tuiRig(ids.map(id => buildDetail({ id, phase: "working", title: `job ${id.slice(-1)}`, turns: [running(1)] })));
		for (const id of ids) await r.w.watch(id);
		try {
			const rows = paint(r.mounted(), 100);
			expect(rows.filter(l => l.trim() === "")).toEqual([]);
			expect(rows).toHaveLength(WIDGET_MAX_ROWS + 1);
			expect(rows.at(-1)).toBe("+1 more · /cloud");
		} finally {
			r.w.unwatch();
		}
	});
});

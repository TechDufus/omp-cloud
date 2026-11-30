import { describe, expect, test } from "bun:test";
import type { JobWidgetView } from "@oh-my-pi/pi-coding-agent/tools/details/job-widget";
import { jobTileNode, jobTilesNode, jobWidgetNode, type JobTile } from "../src/job-tiles";
import { byRole, paint, tree, walk } from "./ui-tree";

const view: JobWidgetView = {
	title: "Fix greeting bug",
	headline: { text: "10%", label: "context", trend: { text: "▲ 9K", tone: "muted" } },
	stage: "» bash: bun test",
	blocks: [
		{ kind: "grid", label: "turns", items: [{ label: "1", text: "turn 1 done", tone: "success" }, { label: "2", text: "turn 2 running", tone: "pending" }] },
		{ kind: "bars", label: "turn time", items: [{ label: "turn 1", value: 72_000, text: "1m 12s" }, { label: "turn 2", value: 120_000, text: "2m" }], max: 120_000 },
		{ kind: "meter", label: "context", value: 0.1, text: "19K / 200K" },
		{ kind: "stat", items: [{ label: "cost", text: "$0.42" }, { label: "id", text: "ab12cd" }] },
	],
	state: "live",
	updatedAt: 1,
};

const tile = (over: Partial<JobTile> = {}): JobTile => ({ id: "FixGreetingBug", type: "task", status: "running", label: "Fix greeting bug", live: true, durationMs: 120_000, widget: view, ...over });

describe("a job tile", () => {
	test("its head is the status dot, the name, the completion ring and the clock", () => {
		const t = tree(jobTileNode(tile({ completionPercent: 42.4 })));
		expect(t.p).toMatchObject({ role: "omp.job.tile", tone: "accent" });
		const head = byRole(t, "omp.job.tile.head");
		expect(head?.c?.map(c => c.p?.role ?? c.k)).toEqual(["omp.job.tile.dot", "omp.job.tile.title", "omp.job.tile.ring", "elapsed"]);
		expect(byRole(t, "omp.job.tile.dot")?.p?.spans).toEqual([{ s: "accent", t: "●", fx: "pulse" }]);
		expect(byRole(t, "omp.job.tile.ring")?.p).toMatchObject({ value: 0.42, label: "42%" });
		expect(head?.c?.at(-1)?.p).toEqual({ age: 120_000, format: "short" });
	});

	test("a task's id is its name; another job's id follows its widget title, and a settled one's clock stops", () => {
		const bash = tree(jobTileNode(tile({ id: "bg_1", type: "bash", status: "completed", live: false, widget: undefined, label: "sleep 600\nsecond line" })));
		expect(byRole(bash, "omp.job.tile.title")?.p?.spans).toEqual([{ t: "sleep 600" }]);
		expect(byRole(bash, "omp.job.tile.id")?.p?.spans).toEqual([{ s: "dim", t: "bg_1" }]);
		expect(byRole(bash, "omp.job.tile.dot")?.p?.spans).toEqual([{ s: "success", t: "✓" }]);
		expect(walk(bash).find(n => n.k === "elapsed")?.p).toMatchObject({ age: 120_000, stopped: 120_000 });
		expect(byRole(tree(jobTileNode(tile())), "omp.job.tile.id")).toBeUndefined();
	});

	test("a live widget gives the figure, its primary block and a quiet stage after the stats", () => {
		const t = tree(jobTileNode(tile()));
		expect(byRole(t, "omp.job.tile.figure")?.p?.spans).toEqual([{ s: "dim", t: "context " }, { t: "10%" }, { s: "muted", t: " ▲ 9K" }]);
		expect(byRole(t, "omp.job.tile.grid")?.p?.spans).toEqual(expect.arrayContaining([{ s: "success", t: "●\u00a0" }]));
		expect(byRole(t, "omp.job.tile.stats")?.p?.spans).toEqual([{ s: "dim", t: "cost " }, { t: "$0.42" }, { s: "dim", t: " · " }, { s: "dim", t: "id " }, { t: "ab12cd" }]);
		expect(byRole(t, "omp.job.tile.stage")?.p?.spans).toEqual([{ s: "dim", t: "» bash: bun test" }]);
	});

	test("without a live widget the stage leads, and a failed exit goes ahead of it", () => {
		const t = tree(jobTileNode(tile({ widget: undefined, stage: "tests failed", exitCode: 1, status: "failed", live: false })));
		expect(t.p).toMatchObject({ tone: "error" });
		expect(byRole(t, "omp.job.tile.lead")?.p?.spans).toEqual([{ s: "error", t: "exit 1" }, { s: "dim", t: " · " }, { t: "tests failed" }]);
	});

	test("tiles are one wrapping row keyed by job id", () => {
		const t = tree(jobTilesNode([tile(), tile({ id: "Other" })], "tiles"));
		expect(t).toMatchObject({ k: "row", key: "tiles", p: { role: "omp.job.tiles", wrap: true } });
		expect(t.c?.map(c => c.p?.role)).toEqual(["omp.job.tile", "omp.job.tile"]);
		expect(new Set(t.c?.map(c => c.key)).size).toBe(2);
	});

	test("a plain terminal paints every tile, each as a tight block of its head and notes", () => {
		const rows = paint(jobTilesNode([tile(), tile({ id: "Other", widget: undefined, stage: "idle", status: "completed", live: false })]), 80);
		const gap = rows.indexOf("");
		expect(rows.slice(0, gap).join("\n")).toMatch(/^● FixGreetingBug +2m 0s\ncontext 10% ▲ 9K\n●\s1\s+●\s2\ncost \$0\.42 · id ab12cd\n» bash: bun test$/);
		expect(rows.slice(gap + 1).join("\n")).toMatch(/^✓ Other +.*\nidle$/);
	});
});

describe("a job widget", () => {
	test("a head over every block, in order", () => {
		const t = tree(jobWidgetNode(view));
		expect(t.p).toMatchObject({ role: "omp.job.widget" });
		expect(byRole(t, "omp.job.widget.title")?.p?.spans).toEqual([{ s: "strong", t: "Fix greeting bug" }]);
		expect(byRole(t, "omp.job.widget.headline")?.p?.spans).toEqual([{ s: "muted", t: "context " }, { s: "num strong", t: "10%" }, { s: "muted", t: " ▲ 9K" }]);
		expect(t.c?.slice(1).map(c => c.p?.role)).toEqual(["omp.job.widget.grid", "omp.job.widget.bars", "omp.job.widget.meter", "omp.job.widget.stat"]);
	});

	test("a plain terminal paints its title, bars and meter", () => {
		const rows = paint(jobWidgetNode(view), 80).join("\n");
		expect(rows).toContain("Fix greeting bug");
		expect(rows).toContain("1m 12s");
		expect(rows).toContain("19K / 200K");
	});

	test("a spark without values waits for data", () => {
		const t = tree(jobWidgetNode({ title: "t", blocks: [{ kind: "spark", label: "tok/s", values: [], min: 0, max: 1, last: "" }], state: "live", updatedAt: 1 }));
		expect(byRole(t, "omp.job.widget.spark")?.c?.[1]?.p?.spans).toEqual([{ s: "dim", t: "waiting for data" }]);
	});
});

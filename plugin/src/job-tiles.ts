/**
 * Job widgets and tiles as nodes, for the plugin's own surfaces (the `/cloud list` tiles, the cloud job's widget views).
 *
 * Ported from omp 19.3's `src/ui/tools/jobs/widget.tsx` (`pi-coding-agent`), which a compiled omp does not serve to
 * extensions: the same tree (roles `omp.job.tiles`, `omp.job.tile`, `omp.job.widget`, status dot, name, id, completion
 * ring and clock over a live widget's figure, primary block and notes), built with the plugin's node kit instead of JSX.
 * Tern draws the nodes natively. omp's own terminal look (`ui/styles/tools/jobs/widget.ts`, `jobTileRows`) is called by omp's
 * wait card and jobs sheet with the job's data and is not registered for these roles, so a plain terminal paints the nodes with
 * pi-tui's generic painters, which stack a tile's parts with a blank row per `xs` gap and drop every tile of a wrapping row but
 * the first (the generic `row` has no wrap). The painters below, registered at load unless omp registers its own, stack them tight.
 */

import { type Painter, defineRolePainter, rolePainterRegistrations } from "@oh-my-pi/pi-tui/term/paint";
import { stack } from "@oh-my-pi/pi-tui/term/painters/layout";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { JobTileType, JobWidgetBlock, JobWidgetMeterBlock, JobWidgetSparkBlock, JobWidgetStatBlock, JobWidgetTrend, JobWidgetView } from "@oh-my-pi/pi-coding-agent/tools/details/job-widget";
import type { TspChartMark, TspSpan, TspTone } from "@oh-my-pi/pi-wire";
import { col, compact, elapsed, node, row, span, stableKey, text, type UiNode } from "./ui";

/** A tile's or a widget's parts one under another with no blank rows between them. */
const paintTight: Painter = (n, cx) => stack(n.children().map(child => cx.paint(child, cx.width)), 0);
/** Tiles one under another, a blank row apart. */
const paintTilesStacked: Painter = (n, cx) => stack(n.children().map(child => cx.paint(child, cx.width)), 1);

if (!rolePainterRegistrations().has("col|omp.job.*")) defineRolePainter("col", "omp.job", paintTight, { prefix: true });
if (!rolePainterRegistrations().has("row|omp.job.tiles")) defineRolePainter("row", "omp.job.tiles", paintTilesStacked);

/** What a glance at a widget reads. */
interface JobWidgetGlance {
	readonly text: string;
	readonly label?: string;
	readonly trend?: JobWidgetTrend;
}

type JobTileStatus = "running" | "completed" | "failed" | "cancelled";

/** One job as a tile draws it. */
export interface JobTile {
	readonly id: string;
	readonly type: JobTileType;
	readonly status: JobTileStatus;
	/** The job's label (a command): the title of a non-task job before a widget names it. */
	readonly label: string;
	/** How long the job has run; none shows no clock. */
	readonly durationMs?: number;
	/** Live: the dot pulses and the clock runs. */
	readonly live: boolean;
	readonly widget?: JobWidgetView;
	/** A task's own completion estimate (0–100). */
	readonly completionPercent?: number;
	/** What the job is doing now, when its widget names nothing. */
	readonly stage?: string;
	readonly exitCode?: number;
}

/** Keys a tile's bars block lists before it counts the rest. */
const TILE_BARS = 3;
/** Cells of a stage a tile's body shows. */
const TILE_LEAD_CELLS = 120;
const DEFAULT_TONE: TspTone = "accent";
const TILE_GLYPH: Record<JobTileStatus, string> = { running: "●", completed: "✓", failed: "✕", cancelled: "■" };
const TILE_TONE: Record<JobTileStatus, TspTone> = { running: "accent", completed: "success", failed: "error", cancelled: "warning" };
/** A figure's leading number and its unit: `1.10k req/s`, `7/9 trials`, `68%`. */
const FIGURE_NUMBER = /^([-+]?(?:\d[\d,]*(?:\.\d+)?|\.\d+)[kKMGT]?%?)(?:\s+|(?=\/)|$)(.*)$/;

/** Styled text as one plain line: escapes and controls gone, whitespace runs one space. */
function plainLine(value: string): string {
	return sanitizeText(value.replace(/\s/g, " ")).replace(/\s+/g, " ").trim();
}

/** The theme color of a tone. */
function toneColor(tone: TspTone): string {
	switch (tone) {
		case "neutral":
			return "text";
		case "accent":
		case "info":
			return "accent";
		case "warning":
		case "pending":
			return "warning";
		case "user":
			return "customMessageLabel";
		default:
			return tone;
	}
}

/** `value / max` clamped to 0–1 (0 for a broken scale). */
function fraction(value: number, max: number): number {
	if (!(max > 0) || !Number.isFinite(value)) return 0;
	return Math.min(1, Math.max(0, value / max));
}

/** The headline as a glance. */
function headlineGlance(view: JobWidgetView): JobWidgetGlance | undefined {
	const headline = view.headline;
	const value = headline ? plainLine(headline.text) : "";
	if (!headline || !value) return undefined;
	const label = headline.label ? plainLine(headline.label) : "";
	return { text: value, ...(label ? { label } : {}), ...(headline.trend ? { trend: headline.trend } : {}) };
}

/** What one glance reads: the headline (its meter's `140/190` when it restates the numerator), else the first spark's or meter's figure. */
function jobWidgetGlance(view: JobWidgetView): JobWidgetGlance | undefined {
	const headline = headlineGlance(view);
	if (headline) {
		const meter = view.blocks.find((block): block is JobWidgetMeterBlock => block.kind === "meter");
		const whole = meter ? plainLine(meter.text) : "";
		const lead = headline.text.trim();
		return whole.startsWith(lead) && /^\s*\/\s*\S/.test(whole.slice(lead.length)) ? { ...headline, text: whole } : headline;
	}
	for (const block of view.blocks) {
		if (block.kind === "spark" && block.values.length > 0 && plainLine(block.last)) return { text: plainLine(block.last), label: plainLine(block.label) };
		if (block.kind === "meter" && plainLine(block.text)) return { text: plainLine(block.text), label: plainLine(block.label) };
	}
	return undefined;
}

/** `p50 41 ms ▼ 12% · errors 0`: dim labels, values in their tone, toned trends. */
function statSpans(block: JobWidgetStatBlock): TspSpan[] {
	const spans: TspSpan[] = [];
	block.items.forEach((entry, index) => {
		if (index > 0) spans.push({ s: "dim", t: " · " });
		spans.push({ s: "dim", t: `${plainLine(entry.label)} ` });
		spans.push(entry.tone ? { s: toneColor(entry.tone), t: plainLine(entry.text) } : { t: plainLine(entry.text) });
		if (entry.trend) spans.push({ s: toneColor(entry.trend.tone), t: ` ${plainLine(entry.trend.text)}` });
	});
	return spans;
}

/** A spark as chart props: columns over its domain, toned reference lines and per-point tooltips. */
function sparkChart(block: JobWidgetSparkBlock) {
	const marks = (block.marks ?? []).map((mark): TspChartMark => {
		const title = plainLine(mark.label);
		return { value: mark.value, ...(mark.tone ? { tone: mark.tone } : {}), ...(title ? { title } : {}) };
	});
	return {
		kind: "bars" as const,
		series: block.values.map((value, index) => {
			const tip = block.tips?.[index];
			return tip ? { value, title: plainLine(tip) } : { value };
		}),
		min: block.min,
		max: block.max,
		...(marks.length > 0 ? { marks } : {}),
		token: toneColor(block.tone ?? DEFAULT_TONE),
		summary: `${plainLine(block.label)} ${plainLine(block.last)}`,
	};
}

// ─── Whole widget ───────────────────────────────────────────────────────────

function waiting(): UiNode {
	return text([span("waiting for data", "dim")], { wrap: "none" });
}

/** A ≈12-cell muted label column before `child`. */
function labelled(label: string, role: string, child: UiNode, key?: string): UiNode {
	return row(
		[text([span(plainLine(label), "muted")], { wrap: "none", truncate: "end", min: { w: "12ch" }, max: { w: "12ch" } }), child],
		{ role, gap: "sm", align: "center" },
		key,
	);
}

function widgetHead(view: JobWidgetView): UiNode {
	const stage = view.stage ? plainLine(view.stage) : "";
	const headline = headlineGlance(view);
	return row(
		compact([
			text([span(plainLine(view.title), "strong")], { role: "omp.job.widget.title", wrap: "none", truncate: "end", ...(stage ? {} : { grow: 1 }) }),
			stage ? text([span(stage, "muted")], { role: "omp.job.widget.stage", wrap: "none", truncate: "end", grow: 1 }) : undefined,
			headline
				? text(
						[
							...(headline.label ? [span(`${headline.label} `, "muted")] : []),
							span(headline.text, "num strong"),
							...(headline.trend ? [span(` ${plainLine(headline.trend.text)}`, toneColor(headline.trend.tone))] : []),
						],
						{ role: "omp.job.widget.headline", wrap: "none" },
					)
				: undefined,
		]),
		{ role: "omp.job.widget.head", gap: "sm", align: "baseline" },
	);
}

function widgetBlock(block: JobWidgetBlock, key: string): UiNode {
	switch (block.kind) {
		case "spark": {
			if (block.values.length === 0) return labelled(block.label, "omp.job.widget.spark", waiting(), key);
			const label = plainLine(block.label);
			const last = plainLine(block.last);
			return row(
				[
					node("chart", { ...sparkChart(block), size: "md", grow: 1 }, undefined, "chart"),
					col(
						compact([
							text([span(last, "num strong")], { wrap: "none" }),
							label && !last.endsWith(label) ? text([span(label, "muted")], { wrap: "none", truncate: "end" }) : undefined,
							...(block.marks ?? []).map(mark => text([span("┄ ", toneColor(mark.tone ?? "muted")), span(plainLine(mark.label), "dim")], { wrap: "none", truncate: "end" })),
						]),
						{ role: "omp.job.widget.side", gap: "none" },
						"side",
					),
				],
				{ role: "omp.job.widget.spark", gap: "sm", align: "center" },
				key,
			);
		}
		case "bars":
			return col(
				[
					text([span(plainLine(block.label), "dim")], { role: "omp.job.widget.caption", wrap: "none", truncate: "end" }),
					block.items.length > 0
						? block.items.map((entry, index) =>
								labelled(
									entry.label,
									"omp.job.widget.bar",
									node("meter", { value: fraction(entry.value, block.max), label: plainLine(entry.text), size: "sm", grow: 1, tone: entry.tone }),
									`${index}`,
								),
							)
						: waiting(),
				],
				{ role: "omp.job.widget.bars", gap: "xs" },
				key,
			);
		case "meter":
			return labelled(
				block.label,
				"omp.job.widget.meter",
				node("meter", { value: fraction(block.value, 1), label: plainLine(block.text), size: "sm", grow: 1, tone: block.tone }),
				key,
			);
		case "stat":
			return text(statSpans(block), { role: "omp.job.widget.stat", wrap: "none", truncate: "end" }, key);
		case "grid":
			return col(
				[
					text([span(plainLine(block.label), "dim")], { role: "omp.job.widget.caption", wrap: "none", truncate: "end" }),
					block.items.length > 0
						? row(
								block.items.map((entry, index) => node("badge", { text: plainLine(entry.label), tone: entry.tone, title: plainLine(entry.text) }, undefined, `${index}`)),
								{ role: "omp.job.widget.cells", gap: "xs", wrap: true },
							)
						: waiting(),
				],
				{ role: "omp.job.widget.grid", gap: "xs" },
				key,
			);
		case "text":
			return text([span(plainLine(block.text), "muted")], { role: "omp.job.widget.text", wrap: "none", truncate: "end" }, key);
	}
}

/** A job's whole widget (role `omp.job.widget`): a head row (title, stage, headline) over every block. */
export function jobWidgetNode(view: JobWidgetView, key?: string): UiNode {
	return col([widgetHead(view), view.blocks.map((block, index) => widgetBlock(block, `${index}-${block.kind}`))], { role: "omp.job.widget", gap: "xs" }, key);
}

// ─── Tiles ──────────────────────────────────────────────────────────────────

/** A task's name; any other job's widget title, else its label's first line, else its id. */
function tileTitle(tile: JobTile): string {
	if (tile.type === "task") return plainLine(tile.id);
	return plainLine(tile.widget?.title ?? "") || plainLine(tile.label.split(/\r?\n/, 1)[0] ?? "") || plainLine(tile.id);
}

/** `p50 41 ms ▲ 8%`: the number between its quiet label and unit, then the toned trend; a label the unit states is dropped. */
function figureSpans(glance: JobWidgetGlance): TspSpan[] {
	const match = FIGURE_NUMBER.exec(glance.text);
	const value = match?.[1] ?? glance.text;
	const unit = (match?.[2] ?? "").replace(/^\/\s*/, "/ ");
	const label = glance.label && !unit.toLowerCase().includes(glance.label.toLowerCase()) ? glance.label : "";
	const spans: TspSpan[] = [];
	if (label) spans.push(span(`${label} `, "dim"));
	spans.push(span(value));
	if (unit) spans.push(span(` ${unit}`, "dim"));
	if (glance.trend) spans.push(span(` ${plainLine(glance.trend.text)}`, toneColor(glance.trend.tone)));
	return spans;
}

/** A tile's picture of its primary block; stats and text read as notes instead. */
function tileVisual(block: JobWidgetBlock | undefined): UiNode | undefined {
	switch (block?.kind) {
		case "spark":
			return block.values.length > 0 ? node("chart", { ...sparkChart(block), role: "omp.job.tile.chart", size: "sm" }, undefined, "visual") : undefined;
		case "meter":
			return node("meter", { role: "omp.job.tile.meter", value: fraction(block.value, 1), size: "sm", tone: block.tone ?? DEFAULT_TONE, grow: 1 }, undefined, "visual");
		case "bars": {
			const shown = block.items.slice(0, TILE_BARS);
			if (shown.length === 0) return undefined;
			const rest = block.items.length - shown.length;
			return col(
				[
					shown.map((entry, index) =>
						row(
							[
								text([span(plainLine(entry.label), "dim")], { role: "omp.job.tile.key", wrap: "none", truncate: "end" }),
								node("meter", { role: "omp.job.tile.meter", value: fraction(entry.value, block.max), size: "sm", tone: entry.tone ?? DEFAULT_TONE, grow: 1 }),
								text([span(plainLine(entry.text))], { role: "omp.job.tile.num", wrap: "none" }),
							],
							{ role: "omp.job.tile.bar", gap: "sm", align: "center" },
							`${index}`,
						),
					),
					rest > 0 ? text([span(`+${rest} more`, "dim")], { role: "omp.job.tile.more", wrap: "none" }) : undefined,
				],
				{ role: "omp.job.tile.bars", gap: "xs" },
				"visual",
			);
		}
		case "grid": {
			if (block.items.length === 0) return undefined;
			// No-break spaces inside a cell: lines wrap between cells only.
			const spans: TspSpan[] = [];
			for (const entry of block.items) {
				if (spans.length > 0) spans.push(span("   "));
				spans.push(span("●\u00a0", toneColor(entry.tone)), span(plainLine(entry.label).replaceAll(" ", "\u00a0"), "dim"));
			}
			return text(spans, { role: "omp.job.tile.grid", wrap: "word" }, "visual");
		}
		default:
			return undefined;
	}
}

/** A live widget's stats and text lines, and the stage (with a failed exit ahead of it): a quiet last line, or the body when nothing charts. */
function tileNotes(tile: JobTile, view: JobWidgetView | undefined, lead: boolean): UiNode[] {
	const stage = plainLine(tile.widget?.stage ?? tile.stage ?? "");
	const failed = tile.exitCode !== undefined && tile.exitCode !== 0 ? `exit ${tile.exitCode}` : "";
	const notes: { role: string; spans: TspSpan[]; wrap: "none" | "word" }[] = [];
	for (const block of view?.blocks ?? []) {
		if (block.kind === "stat" && block.items.length > 0) notes.push({ role: "omp.job.tile.stats", spans: statSpans(block), wrap: "none" });
		else if (block.kind === "text" && plainLine(block.text) && plainLine(block.text) !== stage) notes.push({ role: "omp.job.tile.note", spans: [span(plainLine(block.text), "dim")], wrap: "none" });
	}
	if (stage || failed) {
		const spans: TspSpan[] = [];
		if (failed) spans.push(span(failed, "error"));
		if (failed && stage) spans.push(span(" · ", "dim"));
		if (stage) spans.push(lead ? span(truncate(stage, TILE_LEAD_CELLS)) : span(stage, "dim"));
		if (lead) notes.unshift({ role: "omp.job.tile.lead", spans, wrap: "word" });
		else notes.push({ role: "omp.job.tile.stage", spans, wrap: "none" });
	}
	return notes.map((note, index) =>
		note.wrap === "word" ? text(note.spans, { role: note.role, wrap: "word" }, `note-${index}`) : text(note.spans, { role: note.role, wrap: "none", truncate: "end" }, `note-${index}`),
	);
}

/**
 * One job as a tile (role `omp.job.tile`): a head line (status dot, name, id, completion ring, clock), then what a live
 * widget shows (its figure, primary block and notes) and the stage.
 */
export function jobTileNode(tile: JobTile, key?: string): UiNode {
	const view = tile.widget?.state === "live" ? tile.widget : undefined;
	const glance = view ? jobWidgetGlance(view) : undefined;
	const title = tileTitle(tile);
	const id = plainLine(tile.id);
	const pulse = tile.live && tile.status === "running";
	const percent = tile.completionPercent === undefined ? undefined : Math.round(tile.completionPercent);
	const visual = tileVisual(view?.blocks[0]);
	const clock = tile.durationMs === undefined ? undefined : Math.max(0, Math.round(tile.durationMs));
	return col(
		compact([
			row(
				compact([
					text([{ ...span(TILE_GLYPH[tile.status], toneColor(TILE_TONE[tile.status])), ...(pulse ? { fx: "pulse" as const } : {}) }], { role: "omp.job.tile.dot", wrap: "none" }),
					text([span(title)], { role: "omp.job.tile.title", wrap: "none", truncate: "end", grow: 1 }),
					id === title ? undefined : text([span(id, "dim")], { role: "omp.job.tile.id", wrap: "none" }),
					percent === undefined
						? undefined
						: node(
								"meter",
								{ role: "omp.job.tile.ring", style: "ring", size: "sm", value: fraction(percent, 100), label: `${percent}%`, title: `The agent's own completion estimate: ${percent}%` },
								undefined,
								"ring",
							),
					clock === undefined ? undefined : elapsed(clock, !tile.live, "clock"),
				]),
				{ role: "omp.job.tile.head", gap: "xs", align: "center" },
				"head",
			),
			glance ? text(figureSpans(glance), { role: "omp.job.tile.figure", wrap: "none", truncate: "end" }, "figure") : undefined,
			visual,
			tileNotes(tile, view, !glance && visual === undefined),
		]),
		{ role: "omp.job.tile", tone: TILE_TONE[tile.status], gap: "xs" },
		key,
	);
}

/** Jobs as one wrapping row of equal tiles (role `omp.job.tiles`), keyed by job id. */
export function jobTilesNode(tiles: readonly JobTile[], key?: string): UiNode {
	return row(
		tiles.map(tile => jobTileNode(tile, stableKey(tile.id))),
		{ role: "omp.job.tiles", gap: "none", wrap: true },
		key,
	);
}


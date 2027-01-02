/**
 * Cloud agents as omp draws its own subagents: one TSP `agent` node each, with the fields omp's task card gives a native
 * subagent (`pi-coding-agent/src/ui/tools/task.tsx`, `progressAgent` and `resultAgent`, which extensions cannot import): the
 * name Tern unfolds into the agent's steps (its registry id), a type badge, the task, the status, the model with its thinking
 * dot, the call in flight with its intent and clock, the stats strip (tools, requests, tokens, context, completion, cost, run
 * time), badges, the assignment as the row's hover card and first child, and the agent's own subagents nested under it.
 * Tern draws the node natively; a plain terminal paints it with pi-tui's `agent` painter. Every surface that shows a cloud
 * thread (the transcript's cards, the `cloud` tool's cards, the hub) builds its rows here, so they read the same.
 *
 * {@link LIVE_AGENTS} holds what a running turn reports (its `AgentProgress`, as the job keeps it, and its children): a
 * node built inside an accessor that reads it repaints by itself as the turn moves.
 */

import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { signal } from "@oh-my-pi/pi-tui";
import { formatNumber } from "@oh-my-pi/pi-utils";
import type { TspAgentProps, TspPropNode, TspText, TspTone } from "@oh-my-pi/pi-wire";
import { threadHeading } from "./format";
import type { ThreadMetrics, ThreadSummary } from "./types";
import { md, node, type Child, type UiHandlers, type UiNode } from "./ui";

/** The badge omp shows beside a cloud agent's name, where a native one shows `task` or `explore`. */
export const CLOUD_AGENT_TYPE = "cloud";

/** How deep a cloud agent's children nest under it (omp's own limit is the same order). */
const MAX_DEPTH = 3;

/** One child of a cloud agent as the service reports it (`child_start`, `child_progress`, `child_end`). */
export interface LiveChild {
	/** The service's id of the child's job. */
	key: string;
	kind: "task" | "bash" | "eval";
	/** The child's agent id (a subagent), else "". */
	agent: string;
	label: string;
	description: string;
	status: "running" | "done" | "failed" | "aborted";
	startedAt: number;
	/** When it ended; undefined while it runs. */
	endedAt?: number;
	error?: string;
	progress?: { tools: number; requests: number; tokens: number; cost: number; tool: string; intent: string; args: string; stage: string; context?: { tokens: number; window: number } };
	/** The agent id of the subagent child that started it; "" when the cloud agent itself did. */
	parent: string;
}

/** What the running turns of the session's cloud agents report, by thread; nodes that read it follow it. */
export class LiveAgents {
	readonly #progress = new Map<string, { progress: AgentProgress; at: number }>();
	readonly #children = new Map<string, LiveChild[]>();
	readonly #changed = signal(0);
	readonly #byThread = new Map<string, ReturnType<typeof signal<number>>>();
	readonly #now: () => number;

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	/** Counts every update; reading it in an accessor makes the node follow the ledger. */
	version(): number {
		return this.#changed();
	}

	/** Per-thread update counter so cards for Thread A never recompute on Thread B's events. */
	versionOf(thread: string): number {
		let s = this.#byThread.get(thread);
		if (!s) {
			s = signal(0);
			this.#byThread.set(thread, s);
		}
		return s();
	}

	#bump(thread: string): void {
		this.#changed.update(n => n + 1);
		this.#byThread.get(thread)?.update(n => n + 1);
	}

	/**
	 * The turn's progress of `thread`; undefined when the session never ran its turn. A running turn's `durationMs` is as of
	 * now, not of its last report: a terminal clocks a running row from the age it is sent, so a row rebuilt between reports
	 * must not go back in time.
	 */
	progress(thread: string): AgentProgress | undefined {
		const held = this.#progress.get(thread);
		if (!held || held.progress.status !== "running") return held?.progress;
		return { ...held.progress, durationMs: held.progress.durationMs + Math.max(0, this.#now() - held.at) };
	}

	/** Records the turn's progress (a settled one keeps the turn's numbers), or drops it. */
	setProgress(thread: string, progress: AgentProgress | undefined): void {
		if (progress === undefined) {
			if (!this.#progress.delete(thread)) return;
		} else this.#progress.set(thread, { progress, at: this.#now() });
		this.#bump(thread);
	}

	/** The children `thread`'s agent started that the session has seen, oldest first. */
	children(thread: string): readonly LiveChild[] {
		return this.#children.get(thread) ?? [];
	}

	setChildren(thread: string, children: readonly LiveChild[]): void {
		if (children.length === 0) {
			if (!this.#children.delete(thread)) return;
		} else this.#children.set(thread, [...children]);
		this.#bump(thread);
	}

	clear(): void {
		this.#progress.clear();
		this.#children.clear();
		const signals = [...this.#byThread.values()];
		this.#byThread.clear();
		this.#changed.update(n => n + 1);
		for (const s of signals) s.update(n => n + 1);
	}
}

const THINKING_LEVELS: readonly string[] = [...Object.values(ThinkingLevel), "auto"];

/** Whether `level` is one of omp's thinking levels (a thread's `thinking` is a free string on the wire). */
export function isThinkingLevel(level: string): level is ConfiguredThinkingLevel {
	return THINKING_LEVELS.includes(level);
}

/** The session's live cloud agents ({@link LiveAgents}); the jobs and the children feed it, the views follow it. */
export const LIVE_AGENTS = new LiveAgents();

/** omp's thinking-level token for the model chip's dot (`thinkingToken` of omp's task card). */
export function thinkingToken(level: string | undefined): string | undefined {
	switch (level) {
		case "minimal":
			return "thinkingMinimal";
		case "low":
			return "thinkingLow";
		case "medium":
			return "thinkingMedium";
		case "high":
			return "thinkingHigh";
		case "xhigh":
		case "max":
			return "thinkingXhigh";
		default:
			return undefined;
	}
}

/** Context fill and its `19K / 200K` label, as omp's task card gives them. */
export function contextStats(tokens: number | undefined, window: number | undefined): Pick<NonNullable<TspAgentProps["stats"]>, "context" | "contextLabel"> {
	if (!tokens || tokens <= 0) return {};
	if (!window || window <= 0) return { contextLabel: formatNumber(tokens) };
	return { context: Math.min(1, tokens / window), contextLabel: `${formatNumber(tokens)} / ${formatNumber(window)}` };
}

/** Everything a cloud agent's row shows. */
export interface CloudAgentView {
	/** The name Tern shows and unfolds: the agent's registry id when the session has one. */
	name: string;
	/** The node's identity among its siblings: the thread (or child) id. */
	key: string;
	task?: TspText;
	/** The task as written: the row's hover card and its first child. */
	assignment?: string;
	status: TspAgentProps["status"];
	model?: string;
	/** The thinking level (`high`), drawn as the model chip's dot. */
	thinking?: string;
	tool?: { name: string; intent?: TspText; age?: number } | null;
	stats?: TspAgentProps["stats"];
	badges?: readonly { text: string; tone?: TspTone }[];
	depth?: number;
	expanded: boolean;
	/** The expanded content after the assignment: the reply, the artifacts, the events. */
	body?: Child;
	/** The agent's own children, already built (see {@link childAgentNodes}). */
	nested?: readonly UiNode[];
	/** Events the row takes (a fold a card must keep from the host). */
	on?: UiHandlers;
	/** The agent type badge; {@link CLOUD_AGENT_TYPE} by default. */
	agent?: string;
}

function assignmentProp(text: string | undefined): TspPropNode | undefined {
	const t = text?.trim() ?? "";
	return t === "" ? undefined : { k: "md", p: { role: "omp.task.assignment", text: t } };
}

/** One cloud agent as a TSP `agent` node: see the module comment. */
export function agentNode(v: CloudAgentView): UiNode {
	const assignment = assignmentProp(v.assignment);
	const props: TspAgentProps & { hovercard?: TspPropNode } = {
		name: v.name,
		agent: v.agent ?? CLOUD_AGENT_TYPE,
		...(v.task === undefined || v.task === "" ? {} : { task: v.task }),
		status: v.status,
		...(v.model ? { model: v.model } : {}),
		...(thinkingToken(v.thinking) ? { thinking: thinkingToken(v.thinking) } : {}),
		tool: v.tool ?? null,
		...(v.stats ? { stats: v.stats } : {}),
		retry: null,
		...(v.badges && v.badges.length > 0 ? { badges: v.badges } : {}),
		...(v.depth ? { depth: v.depth } : {}),
		collapsible: true,
		collapsed: !v.expanded,
		...(assignment ? { hovercard: assignment } : {}),
	};
	const children: Child[] = [];
	if (assignment?.k === "md") children.push(md(assignment.p?.text ?? "", { role: "omp.task.assignment" }, "assignment"));
	if (v.body !== undefined) children.push(v.body);
	if (v.nested && v.nested.length > 0) children.push(...v.nested);
	return node("agent", props, children, v.key, v.on);
}

/** The stats strip of a running turn's `AgentProgress`, as omp's `progressAgent` builds it. */
export function progressStats(p: AgentProgress, running: boolean): NonNullable<TspAgentProps["stats"]> {
	return {
		...(p.toolCount ? { tools: p.toolCount } : {}),
		...(p.requests ? { requests: p.requests } : {}),
		...(p.tokens ? { tokens: p.tokens } : {}),
		...contextStats(p.contextTokens, p.contextWindow),
		...(running && p.completionPercent !== undefined ? { done: p.completionPercent / 100 } : {}),
		...(p.cost > 0 ? { cost: p.cost } : {}),
		...(running ? { age: Math.max(0, p.durationMs) } : { took: p.durationMs }),
	};
}

/** The call in flight of a running turn's `AgentProgress`, with its intent (else its argument preview) and its age. */
export function progressTool(p: AgentProgress, now: number): CloudAgentView["tool"] {
	if (!p.currentTool) return null;
	const intent = p.currentToolIntent ?? p.currentToolArgs;
	return { name: p.currentTool, ...(intent ? { intent } : {}), ...(p.currentToolStartMs ? { age: Math.max(0, now - p.currentToolStartMs) } : {}) };
}

/** The child's own row: a subagent as an `agent`, a command (`bash`, `eval`) as one with its kind as the type. */
function childNode(c: LiveChild, all: readonly LiveChild[], now: number, expanded: boolean, depth: number): UiNode {
	const p = c.progress;
	const running = c.status === "running";
	const intent = p ? p.intent || p.args : "";
	const stage = running && p?.stage ? p.stage : "";
	const summary = c.description || c.label;
	const nested = depth < MAX_DEPTH && c.agent !== "" ? all.filter(x => x.parent === c.agent).map(x => childNode(x, all, now, expanded, depth + 1)) : [];
	return agentNode({
		name: c.kind === "task" && c.agent !== "" ? c.agent : c.label,
		key: c.key,
		agent: c.kind === "task" ? "task" : c.kind,
		task: stage ? (summary ? [{ t: summary }, { s: "muted", t: ` · ${stage}` }] : stage) : summary,
		status: c.status,
		tool: running && p && p.tool !== "" ? { name: p.tool, ...(intent ? { intent } : {}) } : null,
		stats: {
			...(p?.tools ? { tools: p.tools } : {}),
			...(p?.requests ? { requests: p.requests } : {}),
			...(p?.tokens ? { tokens: p.tokens } : {}),
			...contextStats(p?.context?.tokens, p?.context?.window),
			...(p?.cost ? { cost: p.cost } : {}),
			...(running ? { age: Math.max(0, now - c.startedAt) } : { took: Math.max(0, (c.endedAt ?? now) - c.startedAt) }),
		},
		depth,
		expanded,
		...(c.error ? { body: node("text", { role: "omp.tool.error", spans: [{ s: "error", t: c.error }], wrap: "word" }, undefined, "error") } : {}),
		nested,
	});
}

/** The children `thread`'s agent started, as nested agent nodes under it: the ones it started itself, theirs under them. */
export function childAgentNodes(thread: string, now: number, expanded: boolean, depth = 1): UiNode[] {
	const all = LIVE_AGENTS.children(thread);
	return all.filter(c => c.parent === "").map(c => childNode(c, all, now, expanded, depth));
}

/** The stats strip of a thread's metrics (finished turns), as a settled agent's. */
export function metricsStats(m: ThreadMetrics | null): NonNullable<TspAgentProps["stats"]> {
	if (!m) return {};
	const tokens = m.usage.inputTokens + m.usage.outputTokens + m.usage.cacheWriteTokens;
	return {
		...(m.tools ? { tools: m.tools } : {}),
		...(m.requests ? { requests: m.requests } : {}),
		...(tokens ? { tokens } : {}),
		...contextStats(m.context?.tokens, m.context?.window),
		...(m.usage.cost > 0 ? { cost: m.usage.cost } : {}),
		...(m.workMs ? { took: m.workMs } : {}),
	};
}

/**
 * What an agent row reads of a thread: a summary or a detail has all of it, and so does the `cloud` tool's `CloudJobThread`
 * (which carries no model, thinking, scratch or pull request: those parts of the row are then left out).
 */
export type AgentThread = Pick<ThreadSummary, "id" | "name" | "title" | "phase" | "archivedAt" | "metrics"> &
	Partial<Pick<ThreadSummary, "model" | "thinking" | "scratch" | "pr">> & { latest: { state: string } | null; question: { text: string } | null };

/** How a thread's phase reads as an agent's status: working is running, a question or an idle thread waits on someone, archived is parked. */
function threadStatus(t: AgentThread): TspAgentProps["status"] {
	if (t.phase === "starting") return "pending";
	if (t.phase === "working") return "running";
	if (t.phase === "failed") return "failed";
	if (t.archivedAt) return "parked";
	if (t.phase === "waiting" || t.question) return "idle";
	return t.latest?.state === "failed" ? "failed" : t.latest?.state === "cancelled" ? "aborted" : t.latest ? "done" : "idle";
}

/** The badges a thread carries beside its name. */
export function threadBadges(t: AgentThread, extra: { readOnly?: boolean } = {}): { text: string; tone?: TspTone }[] {
	const out: { text: string; tone?: TspTone }[] = [];
	if (t.question || t.phase === "waiting") out.push({ text: "needs you", tone: "warning" });
	if (extra.readOnly) out.push({ text: "read-only" });
	if (t.scratch) out.push({ text: "scratch" });
	if (t.pr) out.push({ text: `PR #${t.pr.number}`, tone: "accent" });
	if (t.archivedAt) out.push({ text: "archived", tone: "muted" });
	return out;
}

/**
 * One thread as an agent row: its name (`name`, the registry id or the job id the caller knows it by), heading, status, model,
 * thinking, badges and stats. While its turn runs and the session follows it, the live progress ({@link LIVE_AGENTS}) gives
 * the call in flight and the running stats; otherwise the thread's metrics give the finished ones. Read inside an accessor,
 * the row follows the turn.
 */
export function threadAgentView(t: AgentThread, o: { name: string; now: number; expanded: boolean; readOnly?: boolean; body?: Child; on?: UiHandlers }): CloudAgentView {
	LIVE_AGENTS.version();
	const live = LIVE_AGENTS.progress(t.id);
	const running = live?.status === "running" && (t.phase === "working" || t.phase === "starting");
	// A title the service took from the task's first line may be a Markdown heading (`# Goal`): the row shows its text.
	const heading = threadHeading(t, 80).replace(/^#{1,6}\s+/, "");
	const stage = running && live?.stage ? live.stage : "";
	return {
		name: o.name,
		key: t.id,
		task: stage ? [{ t: heading }, { s: "muted", t: ` · ${stage}` }] : heading,
		status: running ? "running" : threadStatus(t),
		...(t.model ? { model: t.model } : {}),
		...(t.thinking ? { thinking: t.thinking } : {}),
		tool: running && live ? progressTool(live, o.now) : null,
		stats: running && live ? progressStats(live, true) : metricsStats(t.metrics),
		badges: threadBadges(t, { readOnly: o.readOnly }),
		expanded: o.expanded,
		...(o.body === undefined ? {} : { body: o.body }),
		nested: childAgentNodes(t.id, o.now, o.expanded),
		...(o.on ? { on: o.on } : {}),
	};
}

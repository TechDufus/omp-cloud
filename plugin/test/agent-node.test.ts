import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { agentNode, LiveAgents, LIVE_AGENTS, threadAgentView } from "../src/agent-node";
import { col } from "../src/ui";
import { metrics, summary } from "./builders";
import { paint, tree, walk } from "./ui-tree";

const ID = "aaaaaak3x9fa";
const NOW = 1_800_000_000_000;

afterEach(() => {
	setSystemTime();
	LIVE_AGENTS.clear();
});

function progress(over: Partial<AgentProgress> = {}): AgentProgress {
	return { index: 0, id: "FixGreetingBug", agent: "cloud", agentSource: "user", status: "running", task: "fix it", recentTools: [], recentOutput: [], toolCount: 4, tokens: 12_000, requests: 3, cost: 0.42, durationMs: 9_000, contextTokens: 50_000, contextWindow: 200_000, currentTool: "bash", currentToolIntent: "Running tests", currentToolStartMs: NOW - 2_000, ...over };
}

describe("a cloud thread as omp's agent row", () => {
	test("a settled thread carries its model, thinking dot, badges and the finished turns' stats", () => {
		const t = summary({ id: ID, name: "Fix greeting bug", phase: "idle", model: "anthropic/claude-sonnet-5-5", thinking: "high", scratch: true, pr: { number: 7, url: "https://github.com/o/r/pull/7" }, metrics: metrics({ requests: 5, tools: 9, workMs: 61_000, usage: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 1.5 }, context: { tokens: 40_000, window: 200_000, at: "" } }) });
		const p = tree(agentNode(threadAgentView(t, { name: "FixGreetingBug", now: NOW, expanded: false }))).p;
		expect(p).toMatchObject({ name: "FixGreetingBug", agent: "cloud", task: "Fix greeting bug", status: "idle", model: "anthropic/claude-sonnet-5-5", thinking: "thinkingHigh", tool: null, collapsed: true });
		expect(p?.stats).toEqual({ tools: 9, requests: 5, tokens: 1500, context: 0.2, contextLabel: "40K / 200K", cost: 1.5, took: 61_000 });
		expect(p?.badges).toEqual([{ text: "scratch" }, { text: "PR #7", tone: "accent" }]);
	});

	test("while its turn runs, the row shows the call in flight with its intent and clock and the running stats", () => {
		setSystemTime(new Date(NOW));
		LIVE_AGENTS.setProgress(ID, progress());
		const p = tree(agentNode(threadAgentView(summary({ id: ID, phase: "working" }), { name: "FixGreetingBug", now: NOW, expanded: true }))).p;
		expect(p).toMatchObject({ status: "running", tool: { name: "bash", intent: "Running tests", age: 2_000 } });
		expect(p?.stats).toMatchObject({ tools: 4, requests: 3, tokens: 12_000, cost: 0.42, age: 9_000, context: 0.25 });
	});

	test("a row built in an accessor follows the ledger: the next report repaints it", () => {
		const t = summary({ id: ID, phase: "working" });
		const view = col(() => agentNode(threadAgentView(t, { name: "A", now: NOW, expanded: true })));
		LIVE_AGENTS.setProgress(ID, progress({ currentToolIntent: "first" }));
		expect(paint(view).join("\n")).toContain("bash: first");
		LIVE_AGENTS.setProgress(ID, progress({ currentTool: "edit", currentToolIntent: "second" }));
		expect(paint(view).join("\n")).toContain("edit: second");
	});

	test("a running turn's run time is as of the read, not of its last report: a row rebuilt between reports never goes back in time", () => {
		let now = NOW;
		const ledger = new LiveAgents(() => now);
		ledger.setProgress(ID, progress({ durationMs: 30_000 }));
		now += 25_000;
		expect(ledger.progress(ID)?.durationMs).toBe(55_000);
		ledger.setProgress(ID, progress({ durationMs: 55_000, status: "completed" }));
		now += 60_000;
		expect(ledger.progress(ID)?.durationMs).toBe(55_000);
	});

	test("the agent's own subagents nest under it, theirs under them", () => {
		LIVE_AGENTS.setChildren(ID, [
			{ key: "j1", kind: "task", agent: "Explore", label: "Explore", description: "find tests", status: "running", startedAt: NOW - 5_000, parent: "" },
			{ key: "j2", kind: "bash", agent: "", label: "bun test", description: "", status: "done", startedAt: NOW - 4_000, endedAt: NOW - 1_000, parent: "Explore" },
		]);
		const root = tree(agentNode(threadAgentView(summary({ id: ID, phase: "working" }), { name: "A", now: NOW, expanded: true })));
		const agents = walk(root).filter(n => n.k === "agent");
		expect(agents.map(n => [n.p?.name, n.p?.depth])).toEqual([["A", undefined], ["Explore", 1], ["bun test", 2]]);
		expect(agents[2]?.p?.stats).toEqual({ took: 3_000 });
	});
});

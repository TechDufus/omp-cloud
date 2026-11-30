/**
 * A cloud agent as the session omp's interactive mode focuses (the Agent Hub's Enter): omp's own `SessionFocusController`,
 * `EventController` and `UiHelpers` run against the agent's `CloudSession` with a minimal interactive-mode context (the real
 * shell, dock models and transcript presenter; the main session and the cloud client are fakes), and omp's own
 * `SessionStatusLine` reads its facts from it. The session omp is handed is a strict view of the shim: a member it does not
 * answer is a loud failure here, not an `undefined` the caller may shrug off.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { SessionFocusController } from "@oh-my-pi/pi-coding-agent/modes/controllers/session-focus-controller";
import type * as FrameModule from "@oh-my-pi/pi-coding-agent/modes/interactive/frame";
import type { MessageFaceEnv } from "@oh-my-pi/pi-coding-agent/modes/interactive/messages";
import { SessionStatusLine } from "@oh-my-pi/pi-coding-agent/modes/interactive/status-line";
import type * as TranscriptModule from "@oh-my-pi/pi-coding-agent/modes/interactive/transcript";
import type { DisplayFlags } from "@oh-my-pi/pi-coding-agent/modes/interactive/transcript";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { AgentLifecycleApi } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { PresentOptions } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AgentSessionHandle, AgentViewSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { getAssistantMessageLinkTargets } from "@oh-my-pi/pi-coding-agent/session/transcript/link-targets";
import { ServedModelTracker } from "@oh-my-pi/pi-coding-agent/session/transcript/served-model-marker";
import { ensureTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { type JSXNode, signal } from "@oh-my-pi/pi-tui";
import { CloudAgents, CloudSession, SHIM_MEMBERS } from "../src/cloud-agents";
import type { ThreadDetail } from "../src/types";
import { detail, metrics, turn } from "./builders";
import { until } from "./fakes";
import { cleanup, isolateOmp } from "./helpers";

/**
 * omp's `.tsx` modules: the package's `./modes/*` export maps them to `.ts` files, which Bun does not find, so they are
 * loaded by path at runtime. A non-literal specifier keeps tsc on the published `.d.ts` (a literal path would make it check
 * omp's own sources under this repository's stricter options).
 */
const interactive = (name: string): string => join(import.meta.dir, "../../node_modules/@oh-my-pi/pi-coding-agent/src/modes/interactive", `${name}.tsx`);
const { AppFrame } = (await import(interactive("frame"))) as typeof FrameModule;
const { TranscriptPresenter } = (await import(interactive("transcript"))) as typeof TranscriptModule;

const ID = "aaaaaak3x9fa";

const running = (over: Partial<ThreadDetail> = {}): ThreadDetail =>
	detail({ id: ID, name: "Fix greeting bug", phase: "working", model: "anthropic/claude-sonnet-5-5", turns: [turn(1, { state: "running", text: "fix the greeting bug", completedAt: "" })], ...over });

const finished = (over: Partial<ThreadDetail> = {}): ThreadDetail =>
	detail({ id: ID, name: "Fix greeting bug", phase: "idle", model: "anthropic/claude-sonnet-5-5", turns: [turn(1, { state: "done", text: "fix the greeting bug", reply: "All done." })], ...over });

/** The main agent's session, as far as omp reads it while a cloud agent is focused and when the view returns to it. */
const main = {
	isStreaming: false,
	isRetrying: false,
	runStartedAt: undefined,
	extensionRunner: undefined,
	subscribe: () => () => {},
	enableIdleMaintenance() {},
	refreshIdleMaintenance() {},
	settleInFlightMessagePersistence: async () => {},
	activeToolExecutionUpdates: () => [],
	agent: { getPendingToolResults: () => [], state: { streamMessage: null } },
	sessionManager: { getEntries: () => [], getConversationTip: () => undefined, getBranch: () => [], getSessionId: () => "main", getSessionName: () => undefined, getUsageStatistics: () => ({}) },
	buildTranscriptSessionContext: () => ({ messages: [], models: {} }),
	getTodoPhases: () => [],
	getQueuedMessages: () => ({ steering: [], followUp: [], liveSteered: 0 }),
};

/** Members omp reads of a session that are optional probes: absent is the answer ("this session has none of it"). */
const PROBES = new Set(["then", "toJSON", "asymmetricMatch", "getPromptCacheStatus", "fetchUsageReports"]);

const strict = new WeakMap<object, object>();

/** `session` as omp reads it, a member it lacks a loud failure. Methods are bound to the session: its private state is not the proxy's. */
function strictView(session: object): object {
	const known = strict.get(session);
	if (known) return known;
	const view = new Proxy(session, {
		get(target, key) {
			if (typeof key === "string" && !(key in target) && !PROBES.has(key)) throw new Error(`omp read ${key} of the cloud agent's session, which the shim does not answer`);
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	strict.set(session, view);
	return view;
}

interface Rig {
	agents: CloudAgents;
	registry: AgentRegistry;
	focus: SessionFocusController;
	statusLine: SessionStatusLine;
	frame: FrameModule.AppFrame;
	/** Every event omp's event controller was handed while the agent was focused: its type, and when it was handled. */
	handled: { type: string; done: Promise<void> }[];
	agent: string;
}

const rigs: Rig[] = [];

function rig(first: ThreadDetail): Rig {
	const registry = new AgentRegistry();
	registry.register({ id: "Main", displayName: "Main", kind: "main", session: main as unknown as AgentSessionHandle, status: "idle" });
	const agents = new CloudAgents({
		client: async () => {
			throw new Error("no cloud in this test");
		},
		follow: () => {},
		warn: () => {},
		cwd: () => "/work",
		entries: () => [],
		relayFailed: () => {},
		registry: () => registry,
		hydrate: false,
	});
	agents.observe(first);
	const handled: Rig["handled"] = [];
	const frame = new AppFrame({ version: "0", shape: "classic", quiet: true });
	const statusLine = new SessionStatusLine(main as unknown as AgentViewSession, { deferStartupReads: true });
	const display: DisplayFlags = {
		toolOutputExpanded: signal(false),
		toolActivity: signal("detailed"),
		hideThinking: signal(false),
		proseOnlyThinking: signal(true),
		expandThinkingBlocks: signal(false),
		showImages: signal(true),
		renderSvg: signal(true),
		renderEmbeds: signal(true),
		figureCell: signal(undefined),
		figureRows: signal(undefined),
		tableCharts: () => false,
		shellVisualization: signal(true),
		mcpMarkdown: signal(false),
		readPreview: signal(true),
	};
	const messages: MessageFaceEnv = {
		expanded: () => false,
		activityVisible: () => true,
		advisorCollapsedLines: () => 0,
		renderer: () => undefined,
		onRenderError() {},
		imageLinks: () => undefined,
		skillPath: () => undefined,
		actions: () => true,
		hour12: () => undefined,
		promptZones: () => false,
		magicKeywords: () => [],
		onUserAction() {},
	};
	const presenter = new TranscriptPresenter({
		shell: frame.shell,
		get viewSession() {
			return ctx.viewSession as never;
		},
		display,
		pendingShellRuns: frame.pendingShellRuns,
		linkTargets: () => getAssistantMessageLinkTargets({ viewSession: ctx.viewSession as object }),
		messages,
	});
	const widgets: Record<string, unknown> = {
		collabGuest: undefined,
		session: main,
		unsubscribe: undefined,
		clearTransientSessionUi() {},
		statusLine,
		shell: frame.shell,
		composer: frame.composer,
		hud: frame.hud,
		showStatus() {},
		clearPinnedError() {},
		streaming: undefined,
		streamingMessage: undefined,
		clearWorking: () => false,
		showWorking() {},
		setWorkingMessage() {},
		ensureWorkingRow() {},
		setTodos() {},
		showWarning() {},
		showError() {},
		showPinnedError() {},
		setTerminalProgress() {},
		noteDisplayableThinkingContent() {},
		flushPendingModelSwitch: async () => {},
		flushPendingCommandOutput() {},
		syncRetryHintRow() {},
		yieldCompaction: false,
		working: undefined,
		locallySubmittedUserSignatures: new Set<string>(),
		optimisticUserMessageSignature: undefined,
		compactionQueuedMessages: [],
		compactionQueueOrigin: undefined,
		renderSessionContext: (context: never, options: never) => helpers.renderSessionContext(context, options),
		renderSessionContextIncrementally: (context: never, options: never) => helpers.renderSessionContextIncrementally(context, options),
		showActiveModelNotice: () => helpers.showActiveModelNotice(),
		clearPendingExecRuns: () => presenter.clearPendingExecRuns(),
		ui: { requestRender() {}, requestComponentRender() {}, terminal: { setProgress() {} } },
		updatePendingMessagesDisplay: () => helpers.updatePendingMessagesDisplay(),
		updateEditorBorderColor() {},
		reloadTodos: async (source: AgentViewSession) => {
			// What omp's todo HUD reads of the session it shows.
			ctx.todoPhases = source.getTodoPhases();
			source.sessionManager.getBranch();
		},
		syncIdleMaintenanceView: (target: AgentViewSession | null = ctx.viewSession as AgentViewSession) => {
			if (target === null) return;
			target.enableIdleMaintenance({ isBlocked: () => false, scheduledTurn: () => false, onRecap: () => {} });
			target.refreshIdleMaintenance();
		},
		renderInitialMessages: (options: unknown) => helpers.renderInitialMessages(options as never),
		present: (factory: () => JSXNode, options?: PresentOptions) => {
			const transcript = frame.shell.transcript;
			const block = options?.before ? transcript.insertBefore(options.before, factory, options) : transcript.append(factory, options);
			if (!options?.live) transcript.settle(block);
			return block;
		},
		presentAssistant: (message: never, options: never) => presenter.presentAssistant(message, options),
		presentMessage: (message: never, options: never) => presenter.presentMessage(message, options),
		presentToolCall: (spec: never, options: never) => presenter.presentToolCall(spec, options),
		presentReadGroup: (options: never) => presenter.presentReadGroup(options),
		presentExecRun: (run: never, options: never) => presenter.presentExecRun(run, options),
		settings: Settings.isolated(),
		pendingTools: new Map(),
		transcriptBlocks: new WeakMap(),
		toolActivity: display.toolActivity,
		todoPhases: [],
		servedModelTracker: new ServedModelTracker(),
		lastAssistantUsage: undefined,
		initialChatRendered: false,
		isInitialized: true,
		editor: { getText: () => "" },
		shutdownRequested: false,
		keybindings: { getKeys: () => [], keysFor: () => [] },
		sessionManager: { getSessionName: () => undefined },
		effectiveHideThinkingBlock: false,
		proseOnlyThinking: true,
		expandThinkingBlocks: false,
		assistantImagesVisible: true,
		tableChartsVisible: false,
		toolOutputExpanded: false,
		resolveAssistantMessageLinkHrefs: async () => new Map(),
	};
	// A member the real controllers read that this context does not provide is a loud failure, not an undefined.
	const ctx: Record<string, unknown> = new Proxy(widgets, {
		get(target, key) {
			if (typeof key === "string" && key in target) return target[key];
			if (key === "viewSession") return focus.target ?? main;
			if (key === "focusedAgentId") return focus.focusedAgentId;
			if (key === "eventController") return events;
			throw new Error(`the interactive-mode context member ${String(key)} is not provided by this test`);
		},
		set(target, key, value) {
			if (typeof key === "string") target[key] = value;
			return true;
		},
	});
	const events = new EventController(ctx as never);
	const helpers = new UiHelpers(ctx as never);
	const handle = events.handleEvent.bind(events);
	events.handleEvent = event => {
		const done = handle(event);
		handled.push({ type: event.type, done });
		return done;
	};
	const lifecycle = { ensureLive: async (id: string) => strictView(registry.get(id)?.session ?? main) } as unknown as AgentLifecycleApi;
	const focus = new SessionFocusController(ctx as never, registry, () => lifecycle);
	const r: Rig = { agents, registry, focus, statusLine, frame, handled, agent: agents.agentId(ID) ?? "" };
	rigs.push(r);
	return r;
}

beforeEach(async () => {
	await isolateOmp();
	// The settings omp's controllers read through its global `settings`; in memory, nothing on disk.
	await Settings.init({ inMemory: true });
	ensureTheme();
});

afterEach(async () => {
	for (const r of rigs.splice(0)) {
		r.focus.dispose();
		r.statusLine.dispose();
		r.agents.dispose();
	}
	await cleanup();
});

describe("focusing a cloud agent, as the Agent Hub does", () => {
	test("attaches a running agent: omp's controllers read nothing the session lacks", async () => {
		const r = rig(running());
		await r.focus.focusAgent(r.agent);

		expect(r.focus.focusedAgentId).toBe(r.agent);
		expect(r.focus.target).toBeInstanceOf(CloudSession);
		// The replay drew the agent's prompt: the transcript is not empty.
		expect(r.frame.shell.transcript.blocks().length).toBeGreaterThan(0);
	});

	test("attaches an idle agent that finished a turn", async () => {
		const r = rig(finished());
		await r.focus.focusAgent(r.agent);

		expect(r.focus.focusedAgentId).toBe(r.agent);
		expect(r.frame.shell.transcript.blocks().length).toBeGreaterThan(0);
	});

	test("the agent's run state reaches omp's event controller while it is focused", async () => {
		const r = rig(finished());
		await r.focus.focusAgent(r.agent);
		const before = r.handled.length;

		r.agents.observe(running({ turns: [turn(1), turn(2, { state: "running", text: "again", completedAt: "" })] }));
		r.agents.observe(finished({ turns: [turn(1), turn(2, { state: "done", text: "again", reply: "Again." })] }));

		// The focus controller hands each event to omp's event controller through its serialized dispatch chain.
		await until(() => r.handled.length - before >= 2);
		// A handler that read something the shim lacks rejects its promise.
		expect(r.handled.slice(before).map(h => h.type)).toEqual(["agent_start", "agent_end"]);
		await Promise.all(r.handled.map(h => h.done));
	});

	test("the view returns to the main session and the agent's listeners go", async () => {
		const r = rig(running());
		await r.focus.focusAgent(r.agent);
		await r.focus.unfocus();

		expect(r.focus.focusedAgentId).toBeUndefined();
		expect(r.focus.target).toBeUndefined();
		const before = r.handled.length;
		r.agents.observe(finished());
		expect(r.handled).toHaveLength(before);
	});
});

describe("the status line of a focused cloud agent", () => {
	test("reads its facts from the shim, with the thread's model and cost", async () => {
		const r = rig(running({ metrics: metrics({ usage: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 1.07 } }) }));
		await r.focus.focusAgent(r.agent);
		expect(r.focus.target).toBeInstanceOf(CloudSession);

		const facts = r.statusLine.facts();
		expect(facts.model?.id).toBe("claude-sonnet-5-5");
		expect(facts.sessionName).toBe("Fix greeting bug");
		expect(facts.focusedAgentId).toBe(r.agent);
		expect(facts.usage.cost).toBeCloseTo(1.07, 10);
		expect(facts.usage.input).toBe(1000);
	});
});

describe("the members omp reads of the session it focuses", () => {
	/**
	 * Members of `viewSession` that a cloud agent cannot honor and the shim does not answer: a user's command in a focused view
	 * (the model picker, `/thinking`, `/export`). Their handlers report the failure; none is read by the attach, the replay,
	 * the status line or a timer.
	 */
	const COMMANDS = ["applyRoleModel", "exportToHtml", "setThinkingLevel"];
	const OMP = join(import.meta.dir, "..", "..", "node_modules", "@oh-my-pi", "pi-coding-agent", "src");

	/** Every member read as `viewSession.<member>` (or `viewSession.agent.<member>`) anywhere in the pinned omp. Reads through an alias (`const session = ctx.viewSession`) are the real controllers' job in the tests above. */
	async function readOfViewSession(): Promise<Set<string>> {
		const read = new Set<string>();
		for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync(OMP)) {
			const source = await Bun.file(join(OMP, file)).text();
			for (const match of source.matchAll(/\bviewSession\??\.((?:agent\.)?\w+)/g)) if (match[1] !== undefined) read.add(match[1]);
		}
		return read;
	}

	test("the shim answers each one the pinned omp reads, or it is a user command the shim says it cannot honor", async () => {
		const read = await readOfViewSession();
		const answered = new Set(SHIM_MEMBERS.map(m => m.path.split(".").slice(0, m.path.startsWith("agent.") ? 2 : 1).join(".")));
		expect([...read].filter(member => !answered.has(member) && !COMMANDS.includes(member)).sort()).toEqual([]);
		// The list of commands is not a place to park members: each is still read.
		expect(COMMANDS.filter(member => !read.has(member))).toEqual([]);
	});

	test("the shim lacks no member of omp's own view-session interface but those a cloud agent has no use for", async () => {
		const source = await Bun.file(join(OMP, "session", "agent-session-handle.ts")).text();
		/** The members declared in the interface that starts at `declaration`. */
		const declared = (declaration: string): string[] => {
			const open = source.indexOf("{", source.indexOf(declaration));
			let depth = 0;
			let end = open;
			for (; end < source.length; end++) {
				if (source[end] === "{") depth++;
				else if (source[end] === "}" && --depth === 0) break;
			}
			return source
				.slice(open + 1, end)
				.split("\n")
				.flatMap(line => /^\t(?:readonly )?(\w+)\??[(:<]/.exec(line)?.[1] ?? []);
		};
		const r = rig(finished());
		const shim = r.registry.get(r.agent)?.session;
		const members = [...declared("export interface AgentSessionHandle {"), ...declared("export interface AgentViewSession extends AgentSessionHandle")];
		// Not answered, each for a reason: only a worker thread's code reads it, it needs a local `AgentSession` (settings, tool and
		// extension state, the local transcript and its persistence), or it is a user command a cloud agent refuses (see COMMANDS).
		const UNANSWERED = [
			// Read of a parent session when it spawns agents; a cloud agent spawns none here.
			"effectiveExtensionRoots",
			// `=== true` probes of every registered session; absent is false.
			"hindsightActive",
			// `write agent://<id>/model` of the main agent's own children: the thread's model is fixed by the service.
			"applyAgentModelChange",
			// The local session's own settings, model registry plumbing and tools; omp falls back to its global ones.
			"settings",
			"sessionId",
			// A probe: without it the status line fetches no usage reports, which would bill the user's own account lookups to a cloud agent's model.
			"fetchUsageReports",
			// Local transcript and persistence.
			"setTodoPhases",
			"commitTodoPhases",
			"inspectAsyncJob",
			"cancelAsyncJob",
			// User commands.
			"setModelTemporary",
			"getRoleModelCycle",
			"applyRoleModel",
			"setThinkingLevel",
			"exportToHtml",
			"resume",
		];
		expect(members.filter(member => !(member in Object(shim)) && !UNANSWERED.includes(member)).sort()).toEqual([]);
		expect(UNANSWERED.filter(member => !members.includes(member))).toEqual([]);

		// The same for the session manager the view reads: a cloud agent has no session file to write to and no blob store.
		const manager = [...declared("export interface AgentSessionManagerHandle {"), ...declared("export interface AgentViewSessionManager extends AgentSessionManagerHandle")];
		const UNANSWERED_MANAGER = ["getLeafId", "ensureOnDisk", "appendModelUsage", "putBlob", "putBlobSync", "getArtifactPath"];
		const sessionManager = Reflect.get(Object(shim), "sessionManager");
		expect(manager.filter(member => !(member in Object(sessionManager)) && !UNANSWERED_MANAGER.includes(member)).sort()).toEqual([]);
		expect(UNANSWERED_MANAGER.filter(member => !manager.includes(member))).toEqual([]);
	});
});

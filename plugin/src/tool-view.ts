/**
 * The `cloud` tool as pi-tui nodes: `renderCall` while the call runs, `renderResult` once it has a result. omp wraps the
 * nodes in its own tool card. A view of threads (delegate, status, wait, list, send, answer, stop, pull) is a head over one
 * `agent` row per thread, as omp's Task card lists its subagents: each row is built in an accessor, so the turn the session
 * follows ticks it live. Every other op is a head over a `kv` or `md` body. Everything is drawn from the result's typed
 * `details`, its text and the call's arguments; the text the model sees is untouched. A Tern terminal draws the nodes
 * natively and a plain terminal paints them, so the head is the node's own first row (a bare `card`).
 */

import type { ToolRenderResultOptions } from "@oh-my-pi/pi-coding-agent";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import type { TspAgentProps, TspTone } from "@oh-my-pi/pi-wire";
import { agentNode, type AgentThread, childAgentNodes, LIVE_AGENTS, progressStats, progressTool, threadAgentView } from "./agent-node";
import { AGENT_IDS, jobThread, nativeAsk } from "./cards";
import { type CloudJobThread, cloudJobId } from "./cloud-job";
import { isRecord } from "./guards";
import { clip, formatCost, plural } from "./format";
import type { OpDetails, ThreadFailure, ToolDetails } from "./tool";
import type { StatusDetail, WaitDetail } from "./tool-ops";
import * as kit from "./ui";
import type { Child, TspSpan, UiNode } from "./ui";

/** What the render hooks read of the host's options. */
type RenderOptions = Pick<ToolRenderResultOptions, "isPartial"> & Partial<Pick<ToolRenderResultOptions, "expanded">>;

/** The part of the host's result a view reads. */
export interface ViewResult {
	content: { type: string; text?: string }[];
	details?: unknown;
	isError?: boolean;
}

/** What a tool card shows: a head of styled spans, a tone and a body. */
interface View {
	head: TspSpan[];
	tone?: TspTone;
	body: Child[];
}

/** Untrusted text as a row shows it: escapes and control characters dropped, tabs expanded. */
function cleanText(message: string): string {
	return replaceTabs(stripControl(message));
}

/** The text blocks of a result, joined. */
function textOf(result: ViewResult): string {
	return result.content.flatMap(b => (b.type === "text" && typeof b.text === "string" ? [b.text] : [])).join("\n");
}

/** What follows `ok` on the first line of a result's text (`2 of 3 settled (until any)`); "" for none. */
function summaryOf(text: string): string {
	return /^cloud \S+: ok ?(.*)$/.exec(text.split("\n", 1)[0] ?? "")?.[1] ?? "";
}

/** The text the first line leaves. */
function restOf(text: string): string {
	return text.split("\n").slice(1).join("\n").trim();
}

/** The body of the `cloud-output` fence of a result, else the lines after the first. */
function fencedText(text: string): string {
	const lines = text.split("\n");
	const open = lines.findIndex(l => l.startsWith("<cloud-output"));
	const close = lines.lastIndexOf("</cloud-output>");
	return open >= 0 && close > open ? lines.slice(open + 1, close).join("\n") : lines.slice(1).join("\n");
}

function note(message: string, token = "muted"): UiNode {
	return kit.text([kit.span(cleanText(message), token)], { wrap: "word" });
}

/** A failure message: wrapped error text, or a JSON `code` block when the message is structured. */
function errorText(message: string): UiNode {
	const body = cleanText(message).trim();
	return body.includes("\n") && /^[{[]/.test(body) ? kit.code(body, { lang: "json", tone: "error", role: "omp.tool.error" }) : kit.text([kit.span(body, "error")], { wrap: "word", role: "omp.tool.error" });
}

function failureNodes(failures: readonly ThreadFailure[]): UiNode[] {
	return failures.map(f => errorText(`${f.thread}: ${f.error.code}: ${f.error.message}`));
}

/** The bold `toolTitle` title, then the details as muted text; empty details are skipped. */
function toolHead(title: string, ...details: readonly (string | undefined)[]): TspSpan[] {
	const spans: TspSpan[] = [kit.span(title, "toolTitle strong")];
	for (const detail of details) {
		const value = detail === undefined ? "" : cleanText(detail);
		if (value !== "") spans.push(kit.span(" "), kit.span(value, "muted"));
	}
	return spans;
}

function head(op: string, ...details: readonly (string | undefined)[]): TspSpan[] {
	return toolHead(`Cloud ${op}`, ...details);
}

/** An error view: error tone, the head and the message (`<title> failed` when there is none). */
function errorView(title: string, message: string): View {
	return { head: toolHead(title), tone: "error", body: [errorText(cleanText(message).trim() || `${title} failed`)] };
}

/** Stops a child agent row's or section's fold from bubbling up to omp's enclosing `<tool>` card and collapsing the whole call. */
const FOLD_LOCAL: kit.UiHandlers = { onToggle: () => {} };

/** The view as one node: a bare card, which is its head row over its body. */
function viewNode(view: View): UiNode {
	return kit.card({ head: view.head, tone: view.tone, variant: "bare" }, view.body);
}

// ---------------------------------------------------------------------------
// Agent rows
// ---------------------------------------------------------------------------

const PROGRESS_STATUS: Record<AgentProgress["status"], TspAgentProps["status"]> = { pending: "pending", running: "running", completed: "done", failed: "failed", aborted: "aborted" };

/** The name a thread's row shows: the registry id the result carries, else the one the session registered, else its job id. */
function agentName(t: { id: string; name: string; title?: string }, carried?: string | null): string {
	return carried || AGENT_IDS.get(t.id) || cloudJobId(t);
}

/** A task as an agent row's one-line summary: its first line of prose, past blank lines and Markdown headings (`# Target`), which name a section rather than the work. */
function taskSummary(task: string): string {
	const line = task.split("\n").find(l => l.trim() !== "" && !/^\s*#{1,6}\s/.test(l)) ?? "";
	return clip(cleanText(line.trim().replace(/^[-*+]\s+|^\d+[.)]\s+/, "")), 80);
}

/**
 * A thread the result read, as an agent row in an accessor: the turn the session follows ticks it, and a turn that settled
 * after the result shows as it ended rather than as the result left it.
 */
function threadRow(t: AgentThread, name: string, expanded: boolean, extra: { readOnly?: boolean; body?: Child } = {}): Child {
	return () => {
		const view = threadAgentView(t, { name, now: Date.now(), expanded, ...extra, on: FOLD_LOCAL });
		const live = LIVE_AGENTS.progress(t.id);
		return agentNode(view.status === "running" && live && live.status !== "running" ? { ...view, status: PROGRESS_STATUS[live.status], stats: progressStats(live, false) } : view);
	};
}

/** A thread a result names by id alone, with what the call knew of it. */
interface IdRow {
	thread: string;
	name: string;
	/** The status while the session has no turn of the thread: what the call left it at. */
	status: TspAgentProps["status"];
	expanded: boolean;
	task?: string;
	assignment?: string;
	model?: string;
	thinking?: string;
	badges?: { text: string; tone?: TspTone }[];
	body?: Child;
}

/** {@link IdRow} as an agent row in an accessor: the session's live turn of the thread gives its status, call and stats. */
function idRow(r: IdRow): Child {
	return () => {
		LIVE_AGENTS.version();
		const live = LIVE_AGENTS.progress(r.thread);
		const now = Date.now();
		const running = live?.status === "running";
		const model = live?.resolvedModel ?? r.model;
		const thinking = live?.resolvedThinkingLevel ?? r.thinking;
		return agentNode({
			name: r.name,
			key: r.thread,
			...(r.task ? { task: r.task } : {}),
			...(r.assignment ? { assignment: r.assignment } : {}),
			status: live ? PROGRESS_STATUS[live.status] : r.status,
			...(model ? { model } : {}),
			...(thinking ? { thinking } : {}),
			tool: live && running ? progressTool(live, now) : null,
			...(live ? { stats: progressStats(live, running) } : {}),
			...(r.badges && r.badges.length > 0 ? { badges: r.badges } : {}),
			expanded: r.expanded,
			...(r.body === undefined ? {} : { body: r.body }),
			nested: childAgentNodes(r.thread, now, r.expanded),
			on: FOLD_LOCAL,
		});
	};
}

/** The tasks a delegate call names, in order: one `task`, else each of `tasks`. */
function spawnsOf(args: unknown): { name: string; task: string }[] {
	if (!isRecord(args)) return [];
	const named = (t: Record<string, unknown>): { name: string; task: string } => ({ name: typeof t.name === "string" ? t.name : "", task: typeof t.task === "string" ? t.task : "" });
	if (Array.isArray(args.tasks) && args.tasks.length > 0) return args.tasks.map(t => (isRecord(t) ? named(t) : { name: "", task: "" }));
	return typeof args.task === "string" ? [named(args)] : [];
}

// ---------------------------------------------------------------------------
// The call
// ---------------------------------------------------------------------------

/** The call as it runs: the op, what it targets and what it says; a delegation's tasks as pending agent rows. */
function callView(args: unknown): View {
	if (!isRecord(args) || typeof args.op !== "string") return { head: toolHead("Cloud"), body: [] };
	const p: Record<string, unknown> = args;
	const refs = typeof p.thread === "string" ? clip(p.thread, 80) : Array.isArray(p.thread) ? clip(p.thread.filter((x): x is string => typeof x === "string").join(", "), 80) : "";
	const op = args.op;
	switch (op) {
		case "delegate": {
			const spawns = spawnsOf(args);
			return {
				head: head("delegate", spawns.length > 0 ? plural(spawns.length, "task") : undefined),
				body: spawns.map((s, i) => agentNode({ name: cloudJobId({ id: "", name: s.name, title: taskSummary(s.task) }), key: `task-${i}`, task: s.name !== "" ? clip(cleanText(s.name), 80) : taskSummary(s.task), assignment: s.task, status: "pending", expanded: false, on: FOLD_LOCAL })),
			};
		}
		case "send":
		case "answer": {
			const message = typeof p.text === "string" ? p.text : typeof p.answer === "string" ? p.answer : "";
			return { head: head(op, refs), body: message === "" ? [] : [note(clip(message, 300))] };
		}
		default:
			return { head: head(op, refs === "" ? undefined : refs), body: [] };
	}
}

/** The call while it runs; undefined once it has its result, whose view replaces this one. */
export function renderCall(args: unknown, options: RenderOptions): UiNode | undefined {
	return options.isPartial ? viewNode(callView(args)) : undefined;
}

// ---------------------------------------------------------------------------
// wait, status
// ---------------------------------------------------------------------------

type JobStatus = "running" | "failed" | "cancelled" | "completed";

/** Where a thread stood when the result read it, as omp's wait card counts its jobs. */
function jobStatus(t: CloudJobThread): JobStatus {
	if (t.phase === "starting" || t.phase === "working" || t.phase === "waiting") return "running";
	return t.phase === "failed" || t.latest?.state === "failed" ? "failed" : t.latest?.state === "cancelled" ? "cancelled" : "completed";
}

const ORDER: Record<JobStatus, number> = { running: 0, failed: 1, cancelled: 2, completed: 3 };

/**
 * omp's wait card: `waiting on N of M jobs` (`M jobs settled` once none runs) with the done, failed and cancelled counts,
 * as the result read the threads, then an agent row per thread, running ones first. `extra` goes under the rows; a thread
 * the call could not show is a failure.
 */
function jobsView(op: string, shown: readonly { view: CloudJobThread; row: Child }[], failures: readonly ThreadFailure[], extra: readonly UiNode[], text: string): View {
	if (shown.length === 0 && failures.length === 0) {
		return { head: toolHead(`Cloud ${op}`), tone: "warning", body: [kit.text([kit.span(cleanText(restOf(text) || summaryOf(text) || "No threads to show"), "dim")])] };
	}
	const counts = { completed: 0, failed: 0, cancelled: 0, running: 0 };
	const ranked = shown.map(s => ({ ...s, status: jobStatus(s.view) }));
	for (const s of ranked) counts[s.status]++;
	const noun = shown.length === 1 ? "job" : "jobs";
	const title =
		shown.length === 0
			? `${plural(failures.length, "thread")} could not be read`
			: counts.running > 0
				? counts.running === shown.length
					? `waiting on ${shown.length} ${noun}`
					: `waiting on ${counts.running} of ${shown.length} ${noun}`
				: `${shown.length} ${noun} settled`;
	const spans: TspSpan[] = [kit.span(title, "toolTitle strong")];
	if (counts.completed > 0) spans.push(kit.span(` ${counts.completed} done`, "success"));
	if (counts.failed > 0) spans.push(kit.span(` ${counts.failed} failed`, "error"));
	if (counts.cancelled > 0) spans.push(kit.span(` ${counts.cancelled} cancelled`, "warning"));
	const rows = ranked.sort((a, b) => ORDER[a.status] - ORDER[b.status]).map(s => s.row);
	return { head: spans, tone: counts.failed > 0 || failures.length > 0 ? "warning" : counts.running > 0 ? "info" : "success", body: [...rows, ...extra, ...failureNodes(failures)] };
}

function waitView(d: Extract<OpDetails, { op: "wait" }>, text: string, expanded: boolean): View {
	const shown = d.outcomes.flatMap(o => (o.view ? [{ view: o.view, row: threadRow(o.view, agentName(o.view), expanded) }] : []));
	const gone = d.outcomes.filter((o: WaitDetail) => o.view === null).map(o => note(`${o.thread}: ${o.outcome === "deleted" ? "deleted, the thread is gone" : o.outcome === "stale" ? "this session lost contact with the cloud" : o.outcome}`, "warning"));
	return jobsView("wait", shown, d.failures, gone, text);
}

/** One status thread's facts, its row's body: model, following, job, result. */
function statusNote(t: StatusDetail): UiNode {
	const parts = [t.id, t.model || "service default model", `following ${t.following}`, ...(t.job ? [`job ${t.job}`] : []), ...(t.result ? [`${t.result.branch}${t.result.pushed ? " pushed" : ""}`] : [])];
	return kit.text([kit.span(parts.join(" · "), "muted")], { wrap: "word", role: "omp.tool.stats" });
}

function statusView(d: Extract<OpDetails, { op: "status" }>, text: string, expanded: boolean): View {
	const shown = d.threads.map(t => ({ view: t.view, row: threadRow({ ...t.view, model: t.model, scratch: t.scratch }, agentName(t.view, t.job), expanded, { body: statusNote(t) }) }));
	return jobsView("status", shown, d.failures, [], text);
}

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

function listView(d: Extract<OpDetails, { op: "list" }>, expanded: boolean): View {
	const groups = new Map<string, typeof d.threads>();
	for (const t of d.threads) groups.set(t.repo, [...(groups.get(t.repo) ?? []), t]);
	const sections = [...groups].map(([repo, threads]) =>
		kit.node(
			"section",
			{ head: [kit.span(repo, "strong"), kit.span(` · ${plural(threads.length, "thread")}`, "dim")], collapsible: true },
			threads.flatMap(t => [
				threadRow({ ...jobThread(t.card), model: t.card.model, thinking: t.card.thinking, scratch: t.scratch }, agentName(t.card), expanded),
				...(t.card.question !== "" || t.card.phase === "waiting" ? [nativeAsk(t.card)] : []),
			]),
			kit.stableKey(repo),
			FOLD_LOCAL,
		),
	);
	const more = d.next === null ? [] : [kit.text([kit.span(`${d.threads.length} of ${d.total} threads · the next page continues from the cursor`, "dim")], { wrap: "none" })];
	return {
		head: head("list", `${d.threads.length} of ${d.total} threads`),
		tone: "info",
		body: d.threads.length === 0 ? [note("no threads")] : [...sections, ...more],
	};
}

// ---------------------------------------------------------------------------
// The rest
// ---------------------------------------------------------------------------

function factsOf(pairs: readonly (readonly [string, string])[]): UiNode[] {
	const facts = kit.kv(pairs);
	return facts ? [facts] : [];
}

function money(n: number): string {
	return formatCost(n) || "$0";
}

function yesNo(v: boolean): string {
	return v ? "yes" : "no";
}

function infoView(d: Extract<OpDetails, { op: "info" }>): View {
	const l = d.limits;
	const spend = d.spend === null ? "not reported" : `${money(d.spend.todayUSD)} today${d.spend.dayCapUSD > 0 ? ` of ${money(d.spend.dayCapUSD)}` : ""}`;
	return {
		head: head("info", `omp-cloud ${d.service.version || "?"}`),
		tone: "info",
		body: factsOf([
			["cloud", d.active === null ? "none usable" : `${d.active} · ${d.clouds.find(c => c.source === d.active)?.url ?? ""}${d.chosen ? " · this session's choice" : ""}${d.clouds.length > 1 ? ` · ${d.clouds.length} known` : ""}`],
			["service", `omp-cloud ${d.service.version || "unknown"} (api ${d.service.api})`],
			["caller", `${d.caller.kind} ${d.caller.name}`],
			["default model", d.defaultModel || "none"],
			["models", d.models.length === 0 ? "none yet" : `${d.models.slice(0, 6).join(", ")}${d.models.length > 6 ? ` and ${d.models.length - 6} more` : ""}`],
			["capabilities", d.capabilities.length === 0 ? "none reported" : d.capabilities.join(", ")],
			["agents may", d.agents === null ? "" : `fetch ${yesNo(d.agents.fetch)} · web search ${yesNo(d.agents.webSearch)} · browser ${yesNo(d.agents.browser)} · egress ${d.agents.egress.length === 0 ? "open" : plural(d.agents.egress.length, "destination")}${d.agents.readOnly ? " · read-only" : ""}`],
			["toolchain", d.agents === null ? "" : d.agents.packages.join(", ")],
			["results", d.agents === null ? "" : [d.agents.push && `git.push ${d.agents.push}`, d.agents.pr && `pull requests ${d.agents.pr}`, d.agents.sign && `signing ${d.agents.sign}`].filter(Boolean).join(" · ")],
			["plan mode", d.planning ? "on: delegations are read-only" : ""],
			["limits", `message ${l.maxMessageBytes} B · answer ${l.maxAnswerBytes} B · list ${l.listMax} · turns per thread ${l.maxTurns}`],
			["spend", spend],
			["VMs", `${d.vms.running} running · ${d.vms.paused} paused`],
			["threads", `${d.threads.starting} starting · ${d.threads.working} working · ${d.threads.waiting} waiting · ${d.threads.idle} idle · ${d.threads.failed} failed`],
		]),
	};
}

/** Each task as an agent row (its facts the body), a task that failed as its error, then what the service warned of. */
function delegateView(d: Extract<OpDetails, { op: "delegate" }>, expanded: boolean, args: unknown): View {
	const failed = d.outcomes.filter(o => !o.ok).length;
	const started = d.outcomes.length - failed;
	const spawns = spawnsOf(args);
	const body: Child[] = d.outcomes.map(o => {
		if (!o.ok) return errorText(`${d.outcomes.length > 1 ? `task ${o.index + 1}: ` : ""}${o.error.code}: ${o.error.message}`);
		const spawn = spawns[o.index];
		const badges: { text: string; tone?: TspTone }[] = [...(o.readOnly ? [{ text: "read-only" }] : []), ...(o.workspace === "scratch" ? [{ text: "scratch" }] : []), ...(o.replayed ? [{ text: "replayed", tone: "muted" as const }] : [])];
		return idRow({
			thread: o.thread,
			name: agentName({ id: o.thread, name: o.name }, o.agent ?? o.job),
			status: "pending",
			expanded,
			task: o.name !== "" ? clip(cleanText(o.name), 80) : spawn && spawn.task !== "" ? taskSummary(spawn.task) : "",
			...(spawn && spawn.task !== "" ? { assignment: spawn.task } : {}),
			model: o.model,
			badges,
			body: factsOf([
				["thread", o.thread],
				["branch", o.branch],
				["workspace", o.workspace],
				["ref", o.ref],
			]),
		});
	});
	const warnings = d.outcomes.flatMap(o => (o.ok ? o.warnings.map(w => note(`${o.thread}: ${w}`, "warning")) : []));
	return { head: head("delegate", `${started} started${failed > 0 ? `, ${failed} failed` : ""}`), tone: failed === 0 ? "success" : started === 0 ? "error" : "warning", body: [...body, ...warnings] };
}

function sendView(d: Extract<OpDetails, { op: "send" }>, expanded: boolean): View {
	return {
		head: head("send", `${d.thread} ${d.turn === null ? (d.receipt ?? "sent") : `turn ${d.turn}`}`),
		tone: "success",
		body: [
			idRow({
				thread: d.thread,
				name: agentName({ id: d.thread, name: "" }, d.job),
				status: "pending",
				expanded,
				body: factsOf([
					["turn", d.turn === null ? "" : String(d.turn)],
					["delivered", d.receipt ?? ""],
					["mode", d.mode],
					["interrupted", d.interrupted ? "yes" : ""],
					["cancelled", d.cancelled.length > 0 ? d.cancelled.map(t => `turn ${t}`).join(", ") : ""],
					["following", d.following],
					["restoring", d.restoring ? "the VM is being restored" : ""],
				]),
			}),
		],
	};
}

function answerView(d: Extract<OpDetails, { op: "answer" }>, expanded: boolean): View {
	return {
		head: head("answer", `${d.thread} question ${d.turn}:${d.question}`),
		tone: "success",
		body: [
			idRow({
				thread: d.thread,
				name: agentName({ id: d.thread, name: "" }),
				status: "pending",
				expanded,
				body: factsOf([
					["question", `${d.turn}:${d.question} (${d.kind})`],
					["selected", d.selected.join(", ")],
					["answer", clip(d.answer, 300)],
					["still open", d.left.length > 0 ? d.left.map(q => `${q.turn}:${q.id}`).join(", ") : ""],
				]),
			}),
		],
	};
}

function stopView(d: Extract<OpDetails, { op: "stop" }>, expanded: boolean): View {
	const rows = d.outcomes.map(o =>
		idRow({
			thread: o.thread,
			name: agentName({ id: o.thread, name: "" }),
			status: o.stoppedRunning ? "aborted" : "idle",
			expanded,
			body: note(`${o.stoppedRunning ? "stopped the running turn" : "no turn was running"}${o.cancelled > 0 ? ` · cancelled ${plural(o.cancelled, "queued turn")}` : ""}`),
		}),
	);
	return { head: head("stop", plural(d.outcomes.length, "thread")), tone: d.failures.length > 0 ? "warning" : "success", body: [...rows, ...failureNodes(d.failures)] };
}

function pullView(d: Extract<OpDetails, { op: "pull" }>, expanded: boolean): View {
	return {
		head: head("pull", `${d.thread} ${d.mode}`),
		tone: "success",
		body: [
			idRow({
				thread: d.thread,
				name: agentName({ id: d.thread, name: "" }),
				status: "done",
				expanded,
				body: factsOf([
					["mode", d.mode],
					["branch", d.branch],
					["head", d.head.slice(0, 8)],
					["path", d.path],
					["commits", d.commits === null ? "" : String(d.commits)],
					["branch moved", d.checkedOutMoved ? `yes${d.movedIn ? `, in ${d.movedIn}` : ""}` : ""],
					["session", d.session],
				]),
			}),
		],
	};
}

function deleteView(d: Extract<OpDetails, { op: "delete" }>): View {
	return { head: head("delete", plural(d.deleted.length, "thread")), tone: d.failures.length > 0 ? "warning" : "success", body: [...(d.deleted.length > 0 ? [note(`deleted ${d.deleted.join(", ")}`)] : []), ...failureNodes(d.failures)] };
}

function readView(d: Extract<OpDetails, { op: "read" }>, text: string): View {
	const body = fencedText(text);
	return {
		head: head("read", `${d.thread} turn ${d.turn} ${d.part}`, `${d.offset}-${d.end} of ${d.total}`),
		tone: "info",
		body: [kit.md(body), ...(d.next === null ? [] : [note(`the rest continues at offset ${d.next}`)])],
	};
}

function eventsView(d: Extract<OpDetails, { op: "events" }>, text: string): View {
	return { head: head("events", d.thread, plural(d.count, "event")), tone: "info", body: d.count === 0 ? [note("no events")] : [kit.code(fencedText(text))] };
}

function diffView(d: Extract<OpDetails, { op: "diff" }>, text: string): View {
	const range = `${d.base.slice(0, 8)}..${d.head.slice(0, 8)}`;
	const body = fencedText(text);
	if (d.stat) {
		return { head: head("diff", d.thread, `${plural(d.files ?? 0, "file")} +${d.insertions ?? 0} −${d.deletions ?? 0}`), tone: "info", body: [kit.code(body)] };
	}
	return {
		head: head("diff", d.thread, range),
		tone: "info",
		body: [kit.node("diff", { text: body }), ...(d.truncated === null ? [] : [note(`cut: the diff is ${d.truncated} bytes`, "warning")])],
	};
}

function filesView(d: Extract<OpDetails, { op: "files" }>, text: string): View {
	const where = `${d.ref} ${d.commit.slice(0, 8)}`;
	if (d.kind === "tree") return { head: head("files", d.thread, `${d.path === "" ? "/" : d.path} · ${plural(d.entries ?? 0, "entry", "entries")}`), tone: "info", body: [kit.code(fencedText(text))] };
	const binary = text.includes("binary file: its text is not shown");
	return { head: head("files", d.thread, `${d.path} · ${where}`), tone: "info", body: binary ? [note("binary file: its text is not shown")] : [kit.code(fencedText(text), { path: d.path }), ...(d.next === null ? [] : [note(`the rest continues at byte ${d.next}`)])] };
}

/** Any result whose details are absent, old or unknown: its head over its text. */
function textView(op: string, text: string): View {
	const rest = restOf(text);
	return { head: head(op, summaryOf(text) || undefined), body: rest === "" ? [] : [kit.md(rest)] };
}

function resultView(result: ViewResult, expanded: boolean, args: unknown): View {
	const text = textOf(result);
	const d = result.details;
	if (!isRecord(d) || typeof d.op !== "string") return textView("result", text);
	const details = d as unknown as ToolDetails;
	if (result.isError === true || "error" in details) return errorView(`Cloud ${details.op}`, text);
	switch (details.op) {
		case "wait":
			return typeof details.at === "number" && Array.isArray(details.outcomes) ? waitView(details, text, expanded) : textView("wait", text);
		case "status":
			return typeof details.at === "number" && details.threads.every(t => isRecord(t.view)) ? statusView(details, text, expanded) : textView("status", text);
		case "list":
			return typeof details.at === "number" && details.threads.every(t => isRecord(t.card)) ? listView(details, expanded) : textView("list", text);
		case "info":
			return Array.isArray(details.clouds) ? infoView(details) : textView("info", text);
		case "delegate":
			return delegateView(details, expanded, args);
		case "send":
			return sendView(details, expanded);
		case "answer":
			return answerView(details, expanded);
		case "stop":
			return stopView(details, expanded);
		case "pull":
			return pullView(details, expanded);
		case "delete":
			return deleteView(details);
		case "read":
			return readView(details, text);
		case "events":
			return eventsView(details, text);
		case "diff":
			return diffView(details, text);
		case "files":
			return filesView(details, text);
		case "use":
			return {
				head: head("use", details.cloud),
				tone: "success",
				body: factsOf([
					["cloud", details.cloud],
					["url", details.url],
				]),
			};
		case "connect":
			return {
				head: head("connect", `paired with ${details.server}`),
				tone: "success",
				body: factsOf([
					["server", details.server],
					["device", details.device],
					["session", details.using ? "this session uses it now" : "kept existing cloud"],
				]),
			};
		case "preview":
			if ("stopped" in details) {
				return {
					head: head("preview", "stop"),
					tone: "info",
					body: [note(details.stopped === 0 ? "no previews were running" : `stopped ${plural(details.stopped, "preview")}`)],
				};
			}
			return {
				head: head("preview", `${details.thread} :${details.port}`),
				tone: "success",
				body: kit.compact([
					kit.kv([
						["thread", [kit.span(details.thread, "mono")]],
						["port", String(details.port)],
						["url", [kit.span(details.url, "link", { href: details.url })]],
					]),
				]),
			};
	}
}

/** The result as nodes; undefined while it is a progress update (the call view stands then). `args` (the call's) gives a delegation's tasks. */
export function renderResult(result: ViewResult, options: RenderOptions, _theme?: unknown, args?: unknown): UiNode | undefined {
	return options.isPartial ? undefined : viewNode(resultView(result, options.expanded ?? false, args));
}

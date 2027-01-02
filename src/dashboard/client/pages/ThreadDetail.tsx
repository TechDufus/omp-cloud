/** One thread: facts, open questions, live streaming reply, diff inspector, composer, turns timeline and live event feed. */
import { ArrowLeft, Check, ChevronsDownUp, ChevronsUpDown, Copy, Download, RotateCw, Send, Square, Terminal, Trash2, Zap } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
	ApiError,
	answerQuestion,
	deleteThread,
	getThread,
	getThreadTurnText,
	type LiveTextFrame,
	type QuestionView,
	sendMessage,
	stopThread,
	type ThreadDetailView,
	type ThreadEvent,
	type ThreadPhase,
	threadDownloadPath,
	threadEventsPath,
	type TurnState,
	type TurnView,
} from "../api";
import { Markdown } from "../app/Markdown";
import { messageOf, useQuery } from "../app/query";
import { navigate } from "../app/route";
import { emitToast } from "../app/toast";
import { ago, count, dateTime, diffstat, money, safeHref, short } from "../format";
import { Badge, Card, Dot, EmptyState, ErrorState, KeyValues, Modal, PageHeader, Segmented, type SegmentedOption, TableSkeleton, type Tone } from "../kit/ui";
import { LIFECYCLE_KINDS } from "../live";
import { ThreadDiffCard } from "./ThreadDiffCard";
import { contextLabel, MetricsCard, threadLabel } from "./thread-metrics";
import "./threads.css";

/** The feed keeps this many newest events. */
const MAX_FEED_EVENTS = 300;
/** Events of one burst (the backlog on connect) render together. */
const FEED_FLUSH_MS = 60;
/** Relative times go stale between events. */
const REDRAW_MS = 30_000;
const ACTIVE_PHASES: readonly ThreadPhase[] = ["starting", "working", "waiting"];

type TurnTextView = "formatted" | "raw";

const TURN_TEXT_VIEWS: readonly SegmentedOption<TurnTextView>[] = [
	{ value: "formatted", label: "Formatted" },
	{ value: "raw", label: "Raw" },
];
const TURN_TEXT_KEY = "omp-cloud-turn-text";

const PHASE_TONES: Record<ThreadPhase, Tone> = {
	starting: "neutral",
	working: "accent",
	waiting: "warn",
	idle: "ok",
	failed: "bad",
	deleted: "neutral",
};

const TURN_TONES: Record<TurnState, Tone> = {
	queued: "neutral",
	running: "accent",
	done: "ok",
	failed: "bad",
	cancelled: "neutral",
};

export function PhaseBadge({ phase }: { phase: ThreadPhase }) {
	return <Badge tone={PHASE_TONES[phase]}>{phase}</Badge>;
}

/** Single shared 30 s clock for all mounted `<Ago>` spans (starts on first subscriber, stops on last, paused when hidden). */
let sharedTick = 0;
let sharedTimer: number | undefined;
const tickListeners = new Set<() => void>();

function subscribeSharedTick(listener: () => void): () => void {
	tickListeners.add(listener);
	if (sharedTimer === undefined) {
		sharedTimer = window.setInterval(() => {
			if (document.hidden) return;
			sharedTick++;
			for (const cb of tickListeners) cb();
		}, REDRAW_MS);
	}
	return () => {
		tickListeners.delete(listener);
		if (tickListeners.size === 0 && sharedTimer !== undefined) {
			window.clearInterval(sharedTimer);
			sharedTimer = undefined;
		}
	};
}

function getSharedTick(): number {
	return sharedTick;
}

/** Re-renders only this tiny timestamp span on the shared 30 s ticker, without per-row intervals. */
export function Ago({ iso }: { iso: string }) {
	useSyncExternalStore(subscribeSharedTick, getSharedTick);
	return <span title={dateTime(iso)}>{ago(iso)}</span>;
}

/** Kept exported for callers that still want a scoped ticker. */
export function useTicker(enabled: boolean): void {
	const [, setTick] = useState(0);
	useEffect(() => {
		if (!enabled) return;
		return subscribeSharedTick(() => setTick(tick => tick + 1));
	}, [enabled]);
}

function isOpen(turn: TurnView, question: QuestionView): boolean {
	return turn.state === "running" && question.answeredAt === null && !question.expired;
}

const TEXT_ENCODER = new TextEncoder();

function copyText(text: string, label: string): void {
	const clipboard = navigator?.clipboard;
	if (!clipboard?.writeText) {
		emitToast("Clipboard unavailable", "bad");
		return;
	}
	void clipboard.writeText(text).then(
		() => emitToast(`Copied ${label}`, "ok"),
		() => emitToast("Clipboard copy failed", "bad"),
	);
}

export function ThreadDetail({ id, active }: { id: string; active: boolean }) {
	// Scoped live subscription: only refetches when THIS thread emits a lifecycle event or is deleted.
	const thread = useQuery(["thread", id], signal => getThread(id, signal), { enabled: active, live: { threadId: id } });
	const t = thread.data;
	const missing = thread.error instanceof ApiError && thread.error.status === 404;
	const wasLoaded = useRef(false);
	const [busy, setBusy] = useState<"stop" | "delete" | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const [view, setView] = useState<TurnTextView>(() => (localStorage.getItem(TURN_TEXT_KEY) === "raw" ? "raw" : "formatted"));
	const [confirming, setConfirming] = useState(false);
	const [allExpanded, setAllExpanded] = useState<boolean | null>(null);
	const [expandSignal, setExpandSignal] = useState(0);
	const [liveReply, setLiveReply] = useState<{ turn: number; message: number; text: string } | null>(null);
	const [liveActivity, setLiveActivity] = useState<{ kind: string; text: string; at: string } | null>(null);

	const handleLiveText = useCallback((frame: LiveTextFrame) => {
		setLiveReply(prev => {
			if (!prev || prev.turn !== frame.turn || prev.message !== frame.message || frame.offset === 0) {
				return { turn: frame.turn, message: frame.message, text: frame.text };
			}
			// Guard against overlapping frames after reconnect: never truncate backward past already received text.
			if (frame.offset < prev.text.length) {
				const tail = frame.text.slice(prev.text.length - frame.offset);
				return tail === "" ? prev : { turn: frame.turn, message: frame.message, text: prev.text + tail };
			}
			const prefix = prev.text.slice(0, frame.offset);
			return { turn: frame.turn, message: frame.message, text: prefix + frame.text };
		});
	}, []);

	const handleLiveEvent = useCallback((event: ThreadEvent) => {
		if (event.kind === "tool" || event.kind === "assistant") {
			setLiveActivity({ kind: event.kind, text: event.text, at: event.at });
		} else if (
			event.kind === "turn_done" ||
			event.kind === "turn_failed" ||
			event.kind === "turn_cancelled" ||
			event.kind === "thread_failed" ||
			event.kind === "turn_requeued"
		) {
			setLiveReply(null);
			setLiveActivity(null);
		}
	}, []);

	useEffect(() => {
		if (t) {
			wasLoaded.current = true;
			if (t.phase !== "working" && t.phase !== "waiting") {
				setLiveReply(null);
				setLiveActivity(null);
			}
		}
	}, [t]);
	// A thread deleted elsewhere, or by the Delete button, leaves its detail behind.
	useEffect(() => {
		if (missing && wasLoaded.current) navigate("#/threads");
	}, [missing]);

	const back = (
		<a className="btn" data-variant="ghost" href="#/threads">
			<ArrowLeft size={14} /> Threads
		</a>
	);

	if (!t) {
		let body = (
			<Card flush>
				<TableSkeleton rows={6} />
			</Card>
		);
		if (missing) body = <EmptyState title="This thread no longer exists." />;
		else if (thread.error) body = <ErrorState error={messageOf(thread.error)} onRetry={thread.refetch} />;
		return (
			<div className="page">
				<PageHeader title="Thread" actions={back} />
				{body}
			</div>
		);
	}

	async function stop(): Promise<void> {
		setBusy("stop");
		try {
			await stopThread(id);
			setActionError(null);
			emitToast("Stop requested", "info");
			thread.refetch();
		} catch (error) {
			setActionError(messageOf(error));
		} finally {
			setBusy(null);
		}
	}

	async function remove(): Promise<void> {
		setBusy("delete");
		try {
			await deleteThread(id);
			emitToast("Thread deleted", "info");
			navigate("#/threads");
		} catch (error) {
			setActionError(messageOf(error));
			setConfirming(false);
		} finally {
			setBusy(null);
		}
	}

	const label = threadLabel(t, "Untitled thread");
	const open = t.turns.flatMap(turn => turn.questions.filter(q => isOpen(turn, q)).map(question => ({ turn, question })));
	const ordered = [...t.turns].reverse();
	const hasConversation = t.turns.some(turn => turn.state === "done");
	const shownActivity = liveActivity ?? t.activity;

	return (
		<div className="page">
			<PageHeader
				title={label}
				description={
					<span className="row threads-subtitle">
						<PhaseBadge phase={t.phase} />
						{t.archivedAt !== null && <Badge>archived</Badge>}
						<button
							type="button"
							className="copy-pill mono"
							onClick={() => copyText(t.id, "thread ID")}
							title="Copy thread ID"
						>
							{t.id} <Copy size={11} />
						</button>
						{t.name && t.title && (
							<span className="threads-subtitle-title truncate" title={t.title}>
								{t.title}
							</span>
						)}
						{shownActivity && (
							<span className="threads-subtitle-title truncate" title={dateTime(shownActivity.at)}>
								{shownActivity.kind}: {shownActivity.text}
							</span>
						)}
						<span>
							created {dateTime(t.createdAt)} · active <Ago iso={t.lastActivityAt} />
						</span>
					</span>
				}
				actions={
					<>
						{back}
						<button
							type="button"
							className="btn"
							data-size="sm"
							data-variant="ghost"
							onClick={() => copyText(`/cloud pull ${t.id}`, `/cloud pull ${t.id}`)}
							title="Copy /cloud pull command"
						>
							<Terminal size={13} /> Copy pull
						</button>
						{t.result && (
							<a className="btn" data-size="sm" href={threadDownloadPath(id, "result")} download>
								<Download size={13} /> Bundle
							</a>
						)}
						{hasConversation && (
							<a className="btn" data-size="sm" href={threadDownloadPath(id, "conversation")} download>
								<Download size={13} /> Session
							</a>
						)}
						<button
							type="button"
							className="btn"
							data-size="sm"
							disabled={busy !== null || !ACTIVE_PHASES.includes(t.phase)}
							onClick={() => void stop()}
						>
							<Square size={13} /> Stop
						</button>
						<button
							type="button"
							className="btn"
							data-variant="danger"
							data-size="sm"
							disabled={busy !== null}
							onClick={() => setConfirming(true)}
						>
							<Trash2 size={13} /> Delete
						</button>
					</>
				}
			/>
			{thread.error !== undefined && !missing && <ErrorState error={messageOf(thread.error)} onRetry={thread.refetch} />}
			{t.error && <ErrorState error={t.error} />}
			{actionError && <ErrorState error={actionError} />}

			{open.map(({ turn, question }) => (
				<QuestionCard key={`${turn.id}/${question.id}`} threadId={id} turn={turn} question={question} onAnswered={thread.refetch} />
			))}

			<div className="grid grid-main-side">
				<div className="threads-col">
					<Composer threadId={id} phase={t.phase} onSent={thread.refetch} />
					<MetricsCard thread={t} />
					{t.result !== null && <ThreadDiffCard threadId={id} head={t.result.head} active={active} />}
					<Card
						title="Turns"
						description={`${t.turns.length} ${t.turns.length === 1 ? "turn" : "turns"}, newest first`}
						actions={
							<span className="row" style={{ gap: 6 }}>
								{t.turns.length > 1 && (
									<button
										type="button"
										className="btn"
										data-size="sm"
										data-variant="ghost"
										onClick={() => {
											const next = allExpanded === true ? false : true;
											setAllExpanded(next);
											setExpandSignal(s => s + 1);
										}}
										title={allExpanded === true ? "Collapse all turns" : "Expand all turns"}
									>
										{allExpanded === true ? <ChevronsDownUp size={13} /> : <ChevronsUpDown size={13} />}
										{allExpanded === true ? "Collapse" : "Expand all"}
									</button>
								)}
								<Segmented
									size="sm"
									options={TURN_TEXT_VIEWS}
									value={view}
									onChange={next => {
										setView(next);
										localStorage.setItem(TURN_TEXT_KEY, next);
									}}
									aria-label="Turn text"
								/>
							</span>
						}
					>
						{ordered.length === 0 ? (
							<EmptyState title="No turns yet" />
						) : (
							<div className="threads-turns">
								{ordered.map((turn, index) => (
									<TurnBlock
										key={turn.id}
										threadId={id}
										turn={turn}
										defaultOpen={index === 0 || turn.state === "running"}
										forceOpen={allExpanded}
										expandSignal={expandSignal}
										view={view}
										liveReply={turn.state === "running" && liveReply && liveReply.turn === turn.id ? liveReply.text : null}
									/>
								))}
							</div>
						)}
					</Card>
				</div>
				<Card title="Details" className="threads-facts">
					<KeyValues items={factItems(t)} />
				</Card>
			</div>

			<EventFeed id={id} active={active} onLiveText={handleLiveText} onLiveEvent={handleLiveEvent} />

			<Modal
				open={confirming}
				title="Delete thread"
				onClose={() => setConfirming(false)}
				primaryAction={{ label: busy === "delete" ? "Deleting…" : "Delete", onClick: () => void remove(), disabled: busy !== null }}
			>
				<p>
					Delete “{label}” with its turns, events and files? This cannot be undone.
				</p>
			</Modal>
		</div>
	);
}

interface Fact {
	key: string;
	label: string;
	value: ReactNode;
}

function factItems(t: ThreadDetailView): Fact[] {
	const result = t.result;
	let vm = "none";
	if (t.vm) vm = `${t.vm.state} · ${t.vm.sandboxId}${t.vm.pid === null ? "" : ` · pid ${t.vm.pid}`}`;
	else if (t.archivedAt !== null) vm = `archived ${dateTime(t.archivedAt)} — the next message restores it`;
	const items: Fact[] = [
		{ key: "model", label: "Model", value: `${t.model || "service default"}${t.thinking ? ` · thinking ${t.thinking}` : ""}` },
		{ key: "omp", label: "omp", value: t.ompVersion || "—" },
		{ key: "repo", label: "Repository", value: t.repo.remoteURL ? `${t.repo.name} (${t.repo.remoteURL})` : t.repo.name },
		{ key: "branches", label: "Branches", value: `${t.repo.localBranch || "—"} · base ${t.repo.baseRef || "—"}` },
		{
			key: "commits",
			label: "Commits",
			value: `handoff ${short(t.repo.handoffCommit)}${t.repo.baseCommit ? ` on ${short(t.repo.baseCommit)}` : " (full history)"}`,
		},
		{ key: "home", label: "Home", value: t.paths.home || "VM default" },
		{ key: "workspace", label: "Workspace", value: t.paths.workspace || "VM default" },
		{
			key: "vm",
			label: "VM",
			value: vm,
		},
		{
			key: "overlays",
			label: "Config overlays",
			value:
				t.configOverlays.length === 0 ? (
					"none"
				) : (
					<span className="threads-chips">
						{t.configOverlays.map(overlay => (
							<Badge key={overlay} mono>
								{overlay}
							</Badge>
						))}
					</span>
				),
		},
	];
	if (result) {
		items.push({
			key: "result",
			label: "Result",
			value: [
				`${result.branch} @ ${short(result.head)} · ${diffstat(result.filesChanged, result.insertions, result.deletions)}`,
				result.pushed ? ` · pushed${result.pushRef ? ` to ${result.pushRef}` : ""}` : "",
				result.pushError ? ` · push failed: ${result.pushError}` : "",
			].join(""),
		});
	}
	if (t.pr) {
		const href = safeHref(t.pr.url);
		items.push({
			key: "pr",
			label: "Pull request",
			value: href === null ? `#${t.pr.number}` : <a href={href} target="_blank" rel="noreferrer noopener">{`PR #${t.pr.number}`}</a>,
		});
	}
	return items;
}

interface QuestionCardProps {
	threadId: string;
	turn: TurnView;
	question: QuestionView;
	onAnswered: () => void;
}

/** An open question. Its draft lives in this component, so refetches of the thread leave it alone. */
function QuestionCard({ threadId, turn, question: q, onAnswered }: QuestionCardProps) {
	const [selected, setSelected] = useState<string[]>([]);
	const [text, setText] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const toggle = (label: string): void =>
		setSelected(previous => {
			if (previous.includes(label)) return previous.filter(l => l !== label);
			return q.multi ? [...previous, label] : [label];
		});

	async function submit(): Promise<void> {
		const answer = text.trim();
		if (selected.length === 0 && answer === "") {
			setError("Select an option or write an answer.");
			return;
		}
		setBusy(true);
		try {
			await answerQuestion(threadId, turn.id, q.id, { selected, answer });
			setError(null);
			onAnswered();
		} catch (failure) {
			setError(messageOf(failure));
		} finally {
			setBusy(false);
		}
	}

	return (
		<Card
			title={q.header || "The agent asks"}
			className="threads-question"
			actions={<Badge tone="warn">{q.multi ? "choose any" : "waiting"}</Badge>}
		>
			<div className="stack threads-question-body">
				<p className="threads-text">{q.text}</p>
				{q.options.length > 0 && (
					<div className="threads-options">
						{q.options.map((option, index) => (
							<button
								key={option.label}
								type="button"
								className="threads-option"
								aria-pressed={selected.includes(option.label)}
								onClick={() => toggle(option.label)}
							>
								<span className="threads-option-label">
									{option.label}
									{q.recommended === index ? " (recommended)" : ""}
								</span>
								{option.description && <span className="threads-option-description">{option.description}</span>}
							</button>
						))}
					</div>
				)}
				<div className="row">
					<input
						type="text"
						className="input threads-answer"
						value={text}
						placeholder={q.options.length > 0 ? "Or answer in your own words" : "Your answer"}
						onChange={event => setText(event.target.value)}
						onKeyDown={event => {
							if (event.key === "Enter") void submit();
						}}
					/>
					<button type="button" className="btn" data-variant="primary" disabled={busy} onClick={() => void submit()}>
						<Send size={13} /> Send answer
					</button>
				</div>
				{error && <ErrorState error={error} />}
			</div>
		</Card>
	);
}

interface ComposerProps {
	threadId: string;
	phase: ThreadPhase;
	onSent: () => void;
}

function Composer({ threadId, phase, onSent }: ComposerProps) {
	const [text, setText] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const closed = phase === "failed" || phase === "deleted";
	const running = ACTIVE_PHASES.includes(phase);

	async function send(mode: "queue" | "interrupt" = "queue"): Promise<void> {
		const message = text.trim();
		if (message === "" || busy || closed) return;
		setBusy(true);
		try {
			await sendMessage(threadId, message, mode);
			setText("");
			setError(null);
			emitToast(mode === "interrupt" ? "Interrupted and queued new turn" : "Message queued", "ok");
			onSent();
		} catch (failure) {
			setError(messageOf(failure));
		} finally {
			setBusy(false);
		}
	}

	return (
		<Card title="Message" description={running ? "Queue a follow-up turn, or interrupt the running turn." : "Send a follow-up; it runs as the next turn."}>
			<div className="stack threads-composer">
				<textarea
					className="input threads-textarea"
					rows={3}
					value={text}
					placeholder="Send a follow-up message (⌘Enter / Ctrl+Enter sends)"
					onChange={event => setText(event.target.value)}
					onKeyDown={event => {
						if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
							event.preventDefault();
							void send("queue");
						}
					}}
				/>
				<div className="row" style={{ gap: 8 }}>
					<button type="button" className="btn" data-variant="primary" disabled={busy || closed || text.trim() === ""} onClick={() => void send("queue")}>
						<Send size={13} /> {running ? "Queue" : "Send"}
					</button>
					{running && (
						<button
							type="button"
							className="btn"
							data-variant="ghost"
							disabled={busy || closed || text.trim() === ""}
							onClick={() => void send("interrupt")}
							title="Stop the current turn and run this message next"
						>
							<Zap size={13} /> Interrupt &amp; send
						</button>
					)}
					{closed && <span className="micro">This thread is {phase}; it takes no more messages.</span>}
				</div>
				{error && <ErrorState error={error} />}
			</div>
		</Card>
	);
}

function TurnBlock({
	threadId,
	turn,
	defaultOpen,
	forceOpen,
	expandSignal,
	view,
	liveReply,
}: {
	threadId: string;
	turn: TurnView;
	defaultOpen: boolean;
	forceOpen: boolean | null;
	expandSignal: number;
	view: TurnTextView;
	liveReply: string | null;
}) {
	const [isExpanded, setIsExpanded] = useState(defaultOpen);
	const [fullPrompt, setFullPrompt] = useState<string | null>(null);
	const [loadingPrompt, setLoadingPrompt] = useState(false);

	useEffect(() => {
		if (expandSignal > 0 && forceOpen !== null) setIsExpanded(forceOpen);
	}, [expandSignal, forceOpen]);

	useEffect(() => {
		if (turn.state === "running") setIsExpanded(true);
	}, [turn.state]);

	const usage = turn.usage;
	const settled = turn.questions.filter(q => !isOpen(turn, q));
	const work = [
		turn.requests > 0 && `${turn.requests} req`,
		turn.tools > 0 && `${turn.tools} tools`,
		turn.context !== null && `ctx ${contextLabel(turn.context)}`,
	]
		.filter(part => part !== false)
		.join(" · ");
	const promptText = fullPrompt ?? turn.text;
	// Server truncates turn prompts at 2000 UTF-8 bytes (`src/server/views.ts`), so check encoded byte length.
	const mayBeCut = fullPrompt === null && TEXT_ENCODER.encode(turn.text).length >= 1990;
	const loadFullPrompt = () => {
		if (loadingPrompt) return;
		setLoadingPrompt(true);
		getThreadTurnText(threadId, turn.id, "text")
			.then(text => setFullPrompt(text))
			.catch(() => emitToast("Could not load full prompt", "bad"))
			.finally(() => setLoadingPrompt(false));
	};
	const replyText = turn.reply || liveReply || "";
	const isStreaming = turn.state === "running" && !turn.reply && liveReply !== null && liveReply !== "";

	return (
		<details
			className="threads-turn"
			open={isExpanded}
			onToggle={event => setIsExpanded(event.currentTarget.open)}
		>
			<summary>
				<strong>Turn {turn.id}</strong>
				<Badge tone={TURN_TONES[turn.state]}>{turn.state}</Badge>
				<span className="threads-turn-title truncate">{turn.title}</span>
				{work !== "" && (
					<span className="micro threads-turn-metrics" title="Model requests · tool calls · context at the end of the turn">
						{work}
					</span>
				)}
				<span className="micro">
					<Ago iso={turn.completedAt ?? turn.startedAt ?? turn.queuedAt} />
				</span>
			</summary>
			{/* Lazy-mount body only when expanded: avoids rendering Markdown DOM for dozens of collapsed turns. */}
			{isExpanded && (
				<div className="threads-turn-body">
					<div className="threads-label">
						Prompt · {turn.by} · queued {dateTime(turn.queuedAt)}
					</div>
					{view === "raw" ? <p className="threads-text">{promptText}</p> : <Markdown className="threads-md" source={promptText} />}
					{mayBeCut && (
						<button type="button" className="btn" data-size="sm" data-variant="ghost" disabled={loadingPrompt} onClick={loadFullPrompt}>
							{loadingPrompt ? "Loading full prompt…" : "Show full prompt"}
						</button>
					)}
					{replyText !== "" && (
						<>
							<div className="threads-label row" style={{ gap: 6 }}>
								<span>{isStreaming ? "Streaming reply" : "Reply"}</span>
								{isStreaming && <Dot tone="live" pulse />}
							</div>
							{view === "raw" ? (
								<p className="threads-text threads-reply">
									{replyText}
									{isStreaming && <span className="stream-cursor" aria-hidden="true" />}
								</p>
							) : (
								<div className={isStreaming ? "threads-streaming" : undefined}>
									<Markdown className="threads-md threads-reply" source={replyText} />
									{isStreaming && <span className="stream-cursor" aria-hidden="true" />}
								</div>
							)}
						</>
					)}
					{turn.error && <ErrorState error={turn.error} />}
					{usage && (
						<p className="micro">
							in {count(usage.inputTokens)} · out {count(usage.outputTokens)} · cache read {count(usage.cacheReadTokens)} / write{" "}
							{count(usage.cacheWriteTokens)} · {money(usage.cost)}
						</p>
					)}
					{turn.head && (
						<p className="micro">
							head {short(turn.head)} · {diffstat(turn.filesChanged, turn.insertions, turn.deletions)}
							{turn.pushed ? ` · pushed${turn.pushRef ? ` to ${turn.pushRef}` : ""}` : ""}
						</p>
					)}
					{turn.pushError && <ErrorState error={`Push failed: ${turn.pushError}`} />}
					{settled.map(q => (
						<SettledQuestion key={q.id} question={q} />
					))}
				</div>
			)}
		</details>
	);
}

function SettledQuestion({ question: q }: { question: QuestionView }) {
	const given = [...q.selected, q.answer].filter(part => part !== "").join(" · ");
	let outcome = "unanswered";
	if (q.answeredAt !== null) outcome = `${given || "answered"} (${q.answeredBy})`;
	else if (q.expired) outcome = "expired";
	return (
		<div className="threads-qa">
			<div className="threads-label">{q.header ? `${q.header}: ${q.text}` : q.text}</div>
			<p className="threads-text">→ {outcome}</p>
		</div>
	);
}

function isThreadEvent(value: unknown): value is ThreadEvent {
	return (
		typeof value === "object" &&
		value !== null &&
		"seq" in value &&
		typeof value.seq === "number" &&
		"at" in value &&
		typeof value.at === "string" &&
		"kind" in value &&
		typeof value.kind === "string" &&
		"turn" in value &&
		(value.turn === null || typeof value.turn === "number") &&
		"text" in value &&
		typeof value.text === "string"
	);
}

function parseEvent(data: string): ThreadEvent | null {
	let value: unknown;
	try {
		value = JSON.parse(data);
	} catch {
		return null;
	}
	return isThreadEvent(value) ? value : null;
}

function kindTone(kind: string): Tone {
	if (kind === "tool_error" || kind === "turn_failed" || kind === "thread_failed") return "bad";
	if (kind === "turn_done") return "ok";
	if (kind === "question_asked") return "warn";
	return LIFECYCLE_KINDS[kind] === true ? "accent" : "neutral";
}

type FeedFilter = "all" | "lifecycle" | "tools" | "errors";

const FEED_FILTERS: readonly SegmentedOption<FeedFilter>[] = [
	{ value: "all", label: "All" },
	{ value: "lifecycle", label: "Lifecycle" },
	{ value: "tools", label: "Tools" },
	{ value: "errors", label: "Errors" },
];

function parseLiveText(data: string): LiveTextFrame | null {
	try {
		const v: unknown = JSON.parse(data);
		if (
			typeof v === "object" &&
			v !== null &&
			"turn" in v &&
			typeof v.turn === "number" &&
			"message" in v &&
			typeof v.message === "number" &&
			"offset" in v &&
			typeof v.offset === "number" &&
			"text" in v &&
			typeof v.text === "string"
		) {
			return { turn: v.turn, message: v.message, offset: v.offset, text: v.text };
		}
	} catch {
		// ignore malformed frames
	}
	return null;
}

/** The thread's own event stream (`?text=1`): backlog, live events, live streaming reply chunks, and automatic reconnect. */
function EventFeed({
	id,
	active,
	onLiveText,
	onLiveEvent,
}: {
	id: string;
	active: boolean;
	onLiveText: (frame: LiveTextFrame) => void;
	onLiveEvent: (event: ThreadEvent) => void;
}) {
	const [events, setEvents] = useState<ThreadEvent[]>([]);
	const [status, setStatus] = useState("connecting…");
	const [feedFilter, setFeedFilter] = useState<FeedFilter>("all");
	const [epoch, setEpoch] = useState(0);
	const listRef = useRef<HTMLUListElement>(null);
	/** The newest seq that reached the list; a reopened stream resumes after it. */
	const flushed = useRef(0);
	const stick = useRef(true);
	const onLiveTextRef = useRef(onLiveText);
	onLiveTextRef.current = onLiveText;
	const onLiveEventRef = useRef(onLiveEvent);
	onLiveEventRef.current = onLiveEvent;

	useEffect(() => {
		if (!active) return;
		setStatus("connecting…");
		let received = flushed.current;
		let pending: ThreadEvent[] = [];
		let flushTimer: number | undefined;
		let reconnectTimer: number | undefined;
		let closed = false;
		const flush = (): void => {
			flushTimer = undefined;
			const batch = pending;
			pending = [];
			const newest = batch[batch.length - 1];
			if (newest === undefined) return;
			flushed.current = newest.seq;
			// Notify parent once per flushed batch using only the last relevant event so backlog replay never floods React state.
			let latestRelevant: ThreadEvent | null = null;
			for (const event of batch) {
				if (
					event.kind === "tool" ||
					event.kind === "assistant" ||
					event.kind === "turn_done" ||
					event.kind === "turn_failed" ||
					event.kind === "turn_cancelled" ||
					event.kind === "thread_failed" ||
					event.kind === "turn_requeued"
				) {
					latestRelevant = event;
				}
			}
			if (latestRelevant !== null) onLiveEventRef.current(latestRelevant);
			const list = listRef.current;
			stick.current = list === null || list.scrollHeight - list.scrollTop - list.clientHeight < 40;
			setEvents(previous => {
				const next = previous.concat(batch);
				return next.length > MAX_FEED_EVENTS ? next.slice(next.length - MAX_FEED_EVENTS) : next;
			});
		};
		const source = new EventSource(threadEventsPath(id, received, true));
		source.onopen = () => setStatus("live");
		source.onerror = () => {
			if (closed) return;
			if (source.readyState === EventSource.CLOSED) {
				setStatus("disconnected");
				source.close();
				reconnectTimer = window.setTimeout(() => {
					if (!closed) setEpoch(e => e + 1);
				}, 3000);
			} else {
				setStatus("reconnecting…");
			}
		};
		source.addEventListener("text", raw => {
			const frame = parseLiveText((raw as MessageEvent<string>).data);
			if (frame !== null) onLiveTextRef.current(frame);
		});
		// A reconnect resumes by Last-Event-ID, but `after` takes precedence there, so skip seen events.
		source.onmessage = frame => {
			const event = parseEvent(frame.data);
			if (event === null || event.seq <= received) return;
			received = event.seq;
			pending.push(event);
			flushTimer ??= window.setTimeout(flush, FEED_FLUSH_MS);
		};
		return () => {
			closed = true;
			source.close();
			window.clearTimeout(flushTimer);
			window.clearTimeout(reconnectTimer);
		};
	}, [id, active, epoch]);

	const filteredEvents = useMemo(() => {
		if (feedFilter === "all") return events;
		if (feedFilter === "lifecycle") return events.filter(e => LIFECYCLE_KINDS[e.kind] === true);
		if (feedFilter === "tools") return events.filter(e => e.kind === "tool" || e.kind === "tool_start" || e.kind === "tool_end" || e.kind === "tool_error");
		return events.filter(e => e.kind === "tool_error" || e.kind === "turn_failed" || e.kind === "thread_failed" || e.kind === "notice");
	}, [events, feedFilter]);

	useLayoutEffect(() => {
		const list = listRef.current;
		if (list && stick.current) list.scrollTop = list.scrollHeight;
	}, [filteredEvents]);

	const live = status === "live";
	return (
		<Card
			title="Live events"
			description="Real-time event stream for this thread."
			actions={
				<span className="row" style={{ gap: 8 }}>
					<Segmented size="sm" options={FEED_FILTERS} value={feedFilter} onChange={setFeedFilter} aria-label="Filter events" />
					<span className="row" style={{ gap: 5 }}>
						<Dot tone={live ? "live" : "neutral"} pulse={live} />
						<span className="micro">{status}</span>
					</span>
					{status === "disconnected" && (
						<button type="button" className="btn" data-size="sm" data-variant="ghost" onClick={() => setEpoch(e => e + 1)}>
							<RotateCw size={12} /> Reconnect
						</button>
					)}
				</span>
			}
			flush
		>
			{filteredEvents.length === 0 ? (
				<EmptyState title={events.length === 0 ? "No events yet" : "No events match this filter"} />
			) : (
				<ul className="threads-feed" ref={listRef}>
					{filteredEvents.map(event => (
						<li key={event.seq} className="threads-event" data-lifecycle={LIFECYCLE_KINDS[event.kind] === true}>
							<time className="micro" dateTime={event.at}>
								{new Date(event.at).toLocaleTimeString()}
							</time>
							<Badge tone={kindTone(event.kind)} mono>
								{event.kind}
							</Badge>
							{event.turn !== null && <span className="micro">#{event.turn}</span>}
							<span className="threads-event-text">{event.text}</span>
						</li>
					))}
				</ul>
			)}
		</Card>
	);
}

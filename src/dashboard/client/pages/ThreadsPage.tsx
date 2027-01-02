/** Threads: the list grouped by repository, with instant search, live activity patching, and the open thread when named. */
import { RotateCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { listThreads, type ThreadSummaryView } from "../api";
import type { PageProps } from "../app/page";
import { messageOf, useQuery } from "../app/query";
import { navigate } from "../app/route";
import { useSession } from "../app/session";
import { dateTime, diffstat, modelName, money } from "../format";
import {
	Badge,
	Card,
	type Column,
	EmptyState,
	ErrorState,
	LabelCell,
	PageHeader,
	SearchInput,
	Segmented,
	type SegmentedOption,
	Stat,
	StatGrid,
	Table,
	TableSkeleton,
} from "../kit/ui";
import { repoKey, repoLabel } from "./repo-key";
import { ContextCell, threadLabel } from "./thread-metrics";
import { Ago, PhaseBadge, ThreadDetail } from "./ThreadDetail";
import "./threads.css";

type Filter = "all" | "active" | "waiting" | "failed" | "archived";

const FILTERS: readonly SegmentedOption<Filter>[] = [
	{ value: "all", label: "All" },
	{ value: "active", label: "Active", title: "Starting or working" },
	{ value: "waiting", label: "Waiting", title: "Waiting for an answer" },
	{ value: "failed", label: "Failed" },
	{ value: "archived", label: "Archived", title: "VM released after a quiet stretch; the next message restores it" },
];

const FILTER_MATCH: Record<Filter, (thread: ThreadSummaryView) => boolean> = {
	all: () => true,
	active: thread => thread.phase === "starting" || thread.phase === "working",
	waiting: thread => thread.phase === "waiting",
	failed: thread => thread.phase === "failed",
	archived: thread => thread.archivedAt !== null,
};

interface RepoGroup {
	key: string;
	label: string;
	workspace: string;
	threads: ThreadSummaryView[];
	/** Epoch ms of the newest activity in the group. */
	latest: number;
}

function groupByRepo(threads: readonly ThreadSummaryView[]): RepoGroup[] {
	const groups = new Map<string, RepoGroup>();
	for (const thread of threads) {
		const ref = { remoteURL: thread.repo.remoteURL, name: thread.repo.name, workspace: thread.workspace };
		const key = repoKey(ref);
		const activity = Date.parse(thread.lastActivityAt);
		let group = groups.get(key);
		if (!group) {
			group = { key, label: repoLabel(ref), workspace: thread.workspace, threads: [], latest: 0 };
			groups.set(key, group);
		}
		group.threads.push(thread);
		if (activity > group.latest) group.latest = activity;
		if (group.workspace === "") group.workspace = thread.workspace;
	}
	return [...groups.values()].sort((a, b) => b.latest - a.latest);
}

function makeColumns(liveActivities: ReadonlyMap<string, { kind: string; text: string }>): readonly Column<ThreadSummaryView>[] {
	return [
		{
			key: "thread",
			header: "Thread",
			sort: thread => threadLabel(thread, "").toLowerCase(),
			render: thread => {
				const isLivePhase = thread.phase === "starting" || thread.phase === "working" || thread.phase === "waiting";
				const act = (isLivePhase ? liveActivities.get(thread.id) : undefined) ?? thread.activity;
				let secondary = thread.id;
				if (thread.question) secondary = `Asks: ${thread.question.text}`;
				else if (thread.error) secondary = thread.error;
				else if (act) secondary = `${act.kind}: ${act.text}`;
				else if (thread.name && thread.title) secondary = `${thread.title} · ${thread.id}`;
				const href = `#/threads/${encodeURIComponent(thread.id)}`;
				return (
					<a className="threads-row-link" href={href} onClick={e => e.stopPropagation()}>
						<LabelCell primary={threadLabel(thread, "Untitled thread")} secondary={secondary} />
					</a>
				);
			},
		},
		{
			key: "phase",
			header: "Phase",
			width: 148,
			sort: thread => thread.phase,
			render: thread => (
				<span className="row" style={{ gap: 6 }}>
					<PhaseBadge phase={thread.phase} />
					{thread.archivedAt !== null && (
						<span title={`VM released ${dateTime(thread.archivedAt)}; the next message restores it`}>
							<Badge>archived</Badge>
						</span>
					)}
				</span>
			),
		},
		{
			key: "model",
			header: "Model",
			width: 136,
			sort: thread => thread.model,
			render: thread => (
				<span className="mono" title={thread.model || undefined}>
					{thread.model ? modelName(thread.model) : "—"}
				</span>
			),
		},
		{
			key: "context",
			header: "Context",
			width: 112,
			align: "right",
			title: "Share of the model's context window the thread's omp last reported",
			sort: thread => {
				const context = thread.metrics.context;
				return context !== null && context.window > 0 ? context.tokens / context.window : -1;
			},
			render: thread => <ContextCell context={thread.metrics.context} />,
		},
		{
			key: "cost",
			header: "Cost",
			width: 82,
			align: "right",
			sort: thread => thread.metrics.usage.cost,
			render: thread => {
				const { usage, requests, tools } = thread.metrics;
				if (usage.cost === 0) return <span className="muted">—</span>;
				return (
					<span className="num" title={`${requests} requests · ${tools} tool calls`}>
						{money(usage.cost)}
					</span>
				);
			},
		},
		{
			key: "turns",
			header: "Turns",
			width: 74,
			align: "right",
			wrap: true,
			sort: thread => thread.turns,
			render: thread => (
				<div className="threads-turns-cell">
					<span className="num">{thread.turns}</span>
					{thread.queued > 0 && <span className="cell-secondary">+{thread.queued} queued</span>}
				</div>
			),
		},
		{
			key: "changes",
			header: "Changes",
			width: 164,
			wrap: true,
			sort: thread => thread.result?.filesChanged ?? -1,
			render: thread => {
				const result = thread.result;
				if (!result) return <span className="muted">—</span>;
				return (
					<div className="threads-changes">
						<span className="cell-primary">{diffstat(result.filesChanged, result.insertions, result.deletions)}</span>
						<span className="cell-secondary">
							{result.branch}
							{result.pushed ? " · pushed" : ""}
						</span>
					</div>
				);
			},
		},
		{
			key: "updated",
			header: "Updated",
			width: 92,
			align: "right",
			sort: thread => Date.parse(thread.lastActivityAt),
			render: thread => (
				<span className="muted">
					<Ago iso={thread.lastActivityAt} />
				</span>
			),
		},
	];
}

export function ThreadsPage({ active, threadId }: PageProps & { threadId?: string }) {
	const showingList = threadId === undefined;
	const { live } = useSession();
	const threads = useQuery(["threads"], signal => listThreads(signal), { enabled: active && showingList, live: true });
	const [filter, setFilter] = useState<Filter>("all");
	const [search, setSearch] = useState("");
	const searchWrapRef = useRef<HTMLDivElement>(null);
	// Patch live tool/assistant activity directly from global SSE with zero HTTP refetches.
	const [liveActivities, setLiveActivities] = useState<Map<string, { kind: string; text: string }>>(() => new Map());

	useEffect(() => {
		setLiveActivities(prev => (prev.size === 0 ? prev : new Map()));
	}, [threads.data]);

	useEffect(() => {
		if (!active || !showingList) return;
		const stop = live.subscribe(event => {
			if ("deleted" in event) {
				setLiveActivities(prev => {
					if (!prev.has(event.thread)) return prev;
					const next = new Map(prev);
					next.delete(event.thread);
					return next;
				});
				return;
			}
			if (event.kind === "tool" || event.kind === "assistant") {
				setLiveActivities(prev => {
					const next = new Map(prev);
					next.set(event.thread, { kind: event.kind, text: event.text });
					return next;
				});
			} else if (
				event.kind === "turn_done" ||
				event.kind === "turn_failed" ||
				event.kind === "turn_cancelled" ||
				event.kind === "thread_failed" ||
				event.kind === "turn_requeued"
			) {
				setLiveActivities(prev => {
					if (!prev.has(event.thread)) return prev;
					const next = new Map(prev);
					next.delete(event.thread);
					return next;
				});
			}
		});
		return () => {
			stop();
			setLiveActivities(prev => (prev.size === 0 ? prev : new Map()));
		};
	}, [active, showingList, live]);

	// `/` focuses search on the Threads list page.
	useEffect(() => {
		if (!active || !showingList) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
			const target = e.target;
			if (
				target instanceof HTMLElement &&
				(target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)
			) {
				return;
			}
			if (document.querySelector('[aria-modal="true"]')) return;
			e.preventDefault();
			searchWrapRef.current?.querySelector("input")?.focus();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [active, showingList]);

	const all = threads.data;
	const columns = useMemo(() => makeColumns(liveActivities), [liveActivities]);

	const stats = useMemo(() => {
		if (!all) return null;
		let activeN = 0;
		let waitingN = 0;
		let idleN = 0;
		let archivedN = 0;
		let failedN = 0;
		const repos = new Set<string>();
		for (const t of all) {
			repos.add(repoKey({ remoteURL: t.repo.remoteURL, name: t.repo.name, workspace: t.workspace }));
			if (t.phase === "starting" || t.phase === "working") activeN++;
			if (t.phase === "waiting") waitingN++;
			if (t.phase === "idle" && t.archivedAt === null) idleN++;
			if (t.archivedAt !== null) archivedN++;
			if (t.phase === "failed") failedN++;
		}
		return { total: all.length, repos: repos.size, active: activeN, waiting: waitingN, idle: idleN, archived: archivedN, failed: failedN };
	}, [all]);

	const shown = useMemo(() => {
		if (!all) return [];
		const q = search.trim().toLowerCase();
		return all.filter(t => {
			if (!FILTER_MATCH[filter](t)) return false;
			if (q === "") return true;
			const hay = `${t.name} ${t.title} ${t.id} ${t.repo.name} ${t.model} ${t.result?.branch ?? ""}`.toLowerCase();
			return hay.includes(q);
		});
	}, [all, filter, search]);

	const groups = useMemo(() => groupByRepo(shown), [shown]);

	if (threadId !== undefined) return <ThreadDetail key={threadId} id={threadId} active={active} />;

	let body = (
		<Card flush>
			<TableSkeleton rows={6} />
		</Card>
	);
	if (all) {
		if (all.length === 0) body = <EmptyState title="No threads yet" hint="Hand work off from omp with /cloud." />;
		else if (shown.length === 0) body = <EmptyState title="No threads match this filter" hint={search ? "Try clearing your search query." : undefined} />;
		else {
			body = (
				<>
					{groups.map((group, index) => (
						<Card
							key={group.key}
							index={index}
							className="threads-group"
							title={group.label}
							description={`${group.threads.length} ${group.threads.length === 1 ? "thread" : "threads"}${group.workspace ? ` · ${group.workspace}` : ""}`}
							actions={<GroupBadges threads={group.threads} />}
							flush
						>
							<Table
								columns={columns}
								rows={group.threads}
								rowKey={thread => thread.id}
								onRowClick={thread => navigate(`#/threads/${encodeURIComponent(thread.id)}`)}
								initialSort={{ key: "updated", dir: "desc" }}
							/>
						</Card>
					))}
				</>
			);
		}
	} else if (threads.error) body = <ErrorState error={messageOf(threads.error)} onRetry={threads.refetch} />;

	return (
		<div className="page">
			<PageHeader
				title="Threads"
				description="Work handed off from omp, grouped by repository."
				actions={
					<div className="threads-toolbar" ref={searchWrapRef}>
						<SearchInput
							value={search}
							onChange={setSearch}
							placeholder="Filter threads… (/)"
							aria-label="Filter threads"
						/>
						<Segmented options={FILTERS} value={filter} onChange={setFilter} size="sm" aria-label="Filter threads" />
						<button type="button" className="btn" data-size="sm" onClick={() => threads.refetch()}>
							<RotateCw size={13} /> Refresh
						</button>
					</div>
				}
			/>
			<StatGrid>
				<Stat label="Threads" value={stats ? stats.total : "—"} hint={stats ? `${stats.repos} repositories` : undefined} />
				<Stat label="Active" value={stats ? stats.active : "—"} hint="starting or working" />
				<Stat label="Waiting" value={stats ? stats.waiting : "—"} hint="need an answer" />
				<Stat label="Idle" value={stats ? stats.idle : "—"} hint="finished their turns" />
				<Stat label="Archived" value={stats ? stats.archived : "—"} hint="VM released, restorable" />
				<Stat label="Failed" value={stats ? stats.failed : "—"} />
			</StatGrid>
			{all && threads.error !== undefined && <ErrorState error={messageOf(threads.error)} onRetry={threads.refetch} />}
			{body}
		</div>
	);
}

/** Per-phase counts of one repository's threads. */
function GroupBadges({ threads }: { threads: readonly ThreadSummaryView[] }) {
	let waiting = 0;
	let working = 0;
	let failed = 0;
	let archived = 0;
	for (const thread of threads) {
		if (thread.phase === "waiting") waiting++;
		else if (thread.phase === "working" || thread.phase === "starting") working++;
		else if (thread.phase === "failed") failed++;
		if (thread.archivedAt !== null) archived++;
	}
	return (
		<span className="row">
			{working > 0 && <Badge tone="accent">{working} active</Badge>}
			{waiting > 0 && <Badge tone="warn">{waiting} waiting</Badge>}
			{failed > 0 && <Badge tone="bad">{failed} failed</Badge>}
			{archived > 0 && <Badge>{archived} archived</Badge>}
		</span>
	);
}

/** Built-in Diff & Changed-Files inspector for ThreadDetail (powered by /diff?stat=1 and /diff?path=...). */
import { Check, Copy, FileCode2, FileDiff } from "lucide-react";
import { useEffect, useState } from "react";
import { type DiffFileStat, getThreadDiff, getThreadDiffStat } from "../api";
import { messageOf, useQuery } from "../app/query";
import { emitToast } from "../app/toast";
import { Badge, Card, EmptyState, ErrorState, Skeleton, type Tone } from "../kit/ui";

const STATUS_TONE: Record<DiffFileStat["status"], Tone> = {
	A: "ok",
	M: "accent",
	D: "bad",
	R: "warn",
};

export function ThreadDiffCard({ threadId, head, active }: { threadId: string; head: string; active: boolean }) {
	const [open, setOpen] = useState(false);
	const [selectedPath, setSelectedPath] = useState<string>("");
	const [diffText, setDiffText] = useState<string>("");
	const [diffTruncated, setDiffTruncated] = useState<number | null>(null);
	const [diffLoading, setDiffLoading] = useState(false);
	const [diffError, setDiffError] = useState<string | null>(null);
	const [copied, setCopied] = useState(false);

	const stat = useQuery(["thread-diff-stat", threadId, head], signal => getThreadDiffStat(threadId, signal), {
		enabled: active && open,
	});

	// If a new turn removes or renames the selected file, fall back to all files instead of showing "Empty diff".
	useEffect(() => {
		if (selectedPath !== "" && stat.data && !stat.data.files.some(f => f.path === selectedPath)) {
			setSelectedPath("");
		}
	}, [selectedPath, stat.data]);

	useEffect(() => {
		if (!open || !active) return;
		const controller = new AbortController();
		setDiffLoading(true);
		setDiffError(null);
		getThreadDiff(threadId, selectedPath, controller.signal)
			.then(res => {
				if (controller.signal.aborted) return;
				setDiffText(res.text);
				setDiffTruncated(res.truncated);
				setDiffLoading(false);
			})
			.catch((err: unknown) => {
				if (controller.signal.aborted) return;
				setDiffError(messageOf(err));
				setDiffLoading(false);
			});
		return () => controller.abort();
	}, [threadId, head, selectedPath, open, active]);

	const copyDiff = () => {
		if (!diffText) return;
		const clipboard = navigator?.clipboard;
		if (!clipboard?.writeText) {
			emitToast("Clipboard unavailable", "bad");
			return;
		}
		void clipboard.writeText(diffText).then(
			() => {
				setCopied(true);
				emitToast("Copied diff to clipboard", "ok");
				window.setTimeout(() => setCopied(false), 1800);
			},
			() => emitToast("Clipboard copy failed", "bad"),
		);
	};

	return (
		<Card
			title="Changes"
			description={
				stat.data
					? `${stat.data.files.length} ${stat.data.files.length === 1 ? "file" : "files"} · +${stat.data.insertions} -${stat.data.deletions}`
					: "Inspect changed files and unified diff directly from the stored result."
			}
			actions={
				<span className="row" style={{ gap: 6 }}>
					{open && diffText !== "" && (
						<button type="button" className="btn" data-size="sm" data-variant="ghost" onClick={copyDiff}>
							{copied ? <Check size={13} /> : <Copy size={13} />} {copied ? "Copied" : "Copy diff"}
						</button>
					)}
					<button type="button" className="btn" data-size="sm" onClick={() => setOpen(v => !v)}>
						<FileDiff size={13} /> {open ? "Hide diff" : "Inspect diff"}
					</button>
				</span>
			}
		>
			{!open ? null : stat.error ? (
				<ErrorState error={messageOf(stat.error)} onRetry={stat.refetch} />
			) : !stat.data ? (
				<Skeleton height={80} style={{ borderRadius: 8 }} />
			) : stat.data.files.length === 0 ? (
				<EmptyState title="No file changes recorded" />
			) : (
				<div className="diff-shell">
					<div className="diff-files" role="list" aria-label="Changed files">
						<button
							type="button"
							className="diff-file-btn"
							data-active={selectedPath === ""}
							onClick={() => setSelectedPath("")}
						>
							<FileCode2 size={13} />
							<span className="diff-file-path">All changed files ({stat.data.files.length})</span>
							<span className="diff-file-counts mono">
								<span className="diff-add">+{stat.data.insertions}</span>{" "}
								<span className="diff-del">-{stat.data.deletions}</span>
							</span>
						</button>
						{stat.data.files.map(file => (
							<button
								key={file.path}
								type="button"
								className="diff-file-btn"
								data-active={selectedPath === file.path}
								onClick={() => setSelectedPath(file.path)}
								title={file.path}
							>
								<Badge tone={STATUS_TONE[file.status]} mono>
									{file.status}
								</Badge>
								<span className="diff-file-path mono truncate">{file.path}</span>
								<span className="diff-file-counts mono">
									{file.insertions > 0 && <span className="diff-add">+{file.insertions}</span>}
									{file.deletions > 0 && <span className="diff-del"> -{file.deletions}</span>}
								</span>
							</button>
						))}
					</div>
					<div className="diff-viewer">
						{diffLoading ? (
							<Skeleton height={160} style={{ borderRadius: 8 }} />
						) : diffError ? (
							<ErrorState error={diffError} />
						) : diffText === "" ? (
							<EmptyState title="Empty diff" />
						) : (
							<>
								{diffTruncated !== null && (
									<div className="micro diff-truncated">
										Showing first {Math.round(diffText.length / 1024)} KiB of {Math.round(diffTruncated / 1024)} KiB — pick a single file above for its full diff.
									</div>
								)}
								<pre className="diff-code">
									{diffText.split("\n").map((line, i) => {
										let cls = "diff-line";
										if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git")) cls = "diff-line diff-meta";
										else if (line.startsWith("@@")) cls = "diff-line diff-hunk";
										else if (line.startsWith("+")) cls = "diff-line diff-line-add";
										else if (line.startsWith("-")) cls = "diff-line diff-line-del";
										return (
											<div key={i} className={cls}>
												{line || " "}
											</div>
										);
									})}
								</pre>
							</>
						)}
					</div>
				</div>
			)}
		</Card>
	);
}

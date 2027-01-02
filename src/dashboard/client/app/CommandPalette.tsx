/** Cmd+K / Ctrl+K global command palette (jump to any page, thread, or action) and `?` keyboard shortcut sheet. */
import { Command, CornerDownLeft, Keyboard, MessageSquare, Moon, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { listThreads } from "../api";
import { Badge, Modal } from "../kit/ui";
import { threadLabel } from "../pages/thread-metrics";
import { NAV_ITEMS } from "./nav";
import { useQuery } from "./query";
import { navigate } from "./route";
import { type ThemePreference, useThemePreference } from "./theme";

interface PaletteEntry {
	id: string;
	group: "Threads" | "Pages" | "Actions";
	label: string;
	sub?: string;
	badge?: string;
	run: () => void;
}

const NEXT_THEME: Record<ThemePreference, ThemePreference> = {
	system: "light",
	light: "dark",
	dark: "system",
};

export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
	const [query, setQuery] = useState("");
	const [sel, setSel] = useState(0);
	const inputRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const { preference, setPreference } = useThemePreference();
	// Reuses the shared SWR cache so Cmd+K opens immediately with cached threads while refreshing in the background.
	const threadsQuery = useQuery(["threads"], signal => listThreads(signal), { enabled: open });
	const threads = threadsQuery.data ?? [];

	useEffect(() => {
		if (!open) return;
		const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		setQuery("");
		setSel(0);
		const focusTimer = window.setTimeout(() => inputRef.current?.focus(), 0);
		const onWindowKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				onClose();
			}
		};
		window.addEventListener("keydown", onWindowKey);
		return () => {
			window.clearTimeout(focusTimer);
			window.removeEventListener("keydown", onWindowKey);
			opener?.focus();
		};
	}, [open, onClose]);

	const entries = useMemo<PaletteEntry[]>(() => {
		const q = query.trim().toLowerCase();
		const out: PaletteEntry[] = [];
		const go = (hash: string) => {
			onClose();
			navigate(hash);
		};
		for (const item of NAV_ITEMS) {
			if (q === "" || item.label.toLowerCase().includes(q) || item.id.includes(q)) {
				out.push({
					id: `page:${item.id}`,
					group: "Pages",
					label: item.label,
					sub: `G ${item.hotkey.toUpperCase()}`,
					run: () => go(item.hash),
				});
			}
		}
		if (q === "" || "theme dark light system".includes(q)) {
			out.push({
				id: "action:theme",
				group: "Actions",
				label: `Switch theme (current: ${preference})`,
				run: () => {
					setPreference(NEXT_THEME[preference]);
					onClose();
				},
			});
		}
		let threadCount = 0;
		for (const t of threads) {
			const label = threadLabel(t, "Untitled thread");
			const hay = `${label} ${t.title} ${t.id} ${t.repo.name} ${t.model}`.toLowerCase();
			if (q !== "" && !hay.includes(q)) continue;
			out.push({
				id: `thread:${t.id}`,
				group: "Threads",
				label,
				sub: `${t.repo.name || "scratch"} · ${t.id}`,
				badge: t.phase,
				run: () => go(`#/threads/${encodeURIComponent(t.id)}`),
			});
			if (++threadCount >= 24) break;
		}
		return out;
	}, [query, threads, preference, setPreference, onClose]);

	useEffect(() => {
		setSel(prev => (entries.length === 0 ? 0 : Math.min(prev, entries.length - 1)));
	}, [entries.length]);

	useEffect(() => {
		if (!open) return;
		const active = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
		active?.scrollIntoView({ block: "nearest" });
	}, [open, sel]);

	if (!open) return null;

	const onKeyDown = (e: React.KeyboardEvent) => {
		if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
			e.preventDefault();
			setSel(prev => (entries.length === 0 ? 0 : (prev + 1) % entries.length));
		} else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
			e.preventDefault();
			setSel(prev => (entries.length === 0 ? 0 : (prev - 1 + entries.length) % entries.length));
		} else if (e.key === "Enter") {
			e.preventDefault();
			entries[sel]?.run();
		}
	};

	return createPortal(
		<div className="palette-backdrop" role="dialog" aria-modal="true" aria-label="Command palette" onClick={onClose}>
			<div className="palette-box" onClick={e => e.stopPropagation()} onKeyDown={onKeyDown}>
				<div className="palette-head">
					<Search size={15} className="muted" />
					<input
						ref={inputRef}
						type="text"
						className="palette-input"
						value={query}
						onChange={e => {
							setQuery(e.target.value);
							setSel(0);
						}}
						placeholder="Jump to a thread, page, or action…"
						aria-label="Search threads, pages, or actions"
					/>
					<span className="kbd">ESC</span>
				</div>
				<div className="palette-list" ref={listRef}>
					{entries.length === 0 ? (
						<div className="palette-empty muted">No matching threads or commands.</div>
					) : (
						entries.map((entry, index) => (
							<button
								key={entry.id}
								type="button"
								className="palette-row"
								data-active={index === sel}
								onMouseEnter={() => setSel(index)}
								onClick={() => entry.run()}
							>
								<span className="palette-icon">
									{entry.group === "Threads" ? (
										<MessageSquare size={14} />
									) : entry.group === "Actions" ? (
										<Moon size={14} />
									) : (
										<Command size={14} />
									)}
								</span>
								<span className="palette-main">
									<span className="palette-label truncate">{entry.label}</span>
									{entry.sub && <span className="palette-sub mono truncate">{entry.sub}</span>}
								</span>
								{entry.badge && <Badge>{entry.badge}</Badge>}
								{index === sel && <CornerDownLeft size={13} className="muted" />}
							</button>
						))
					)}
				</div>
				<div className="palette-foot micro">
					<span>↑↓ navigate · Enter open · Esc close</span>
				</div>
			</div>
		</div>,
		document.body,
	);
}

export function ShortcutsModal({ open, onClose }: { open: boolean; onClose: () => void }) {
	const navLegend = NAV_ITEMS.map(item => `${item.hotkey.toUpperCase()} ${item.label}`).join(", ");
	const items: [string, string][] = [
		["⌘K / Ctrl+K", "Open command palette"],
		["/", "Focus search on Threads page"],
		["G then letter", `Jump to page (${navLegend})`],
		["⌘Enter / Ctrl+Enter", "Send message in thread composer"],
		["?", "Show keyboard shortcuts"],
		["Esc", "Close dialog or navigation drawer"],
	];
	return (
		<Modal open={open} title="Keyboard shortcuts" onClose={onClose}>
			<div className="shortcuts-list">
				{items.map(([keys, desc]) => (
					<div key={keys} className="shortcuts-row">
						<span className="kbd">{keys}</span>
						<span>{desc}</span>
					</div>
				))}
			</div>
		</Modal>
	);
}

export { Keyboard };

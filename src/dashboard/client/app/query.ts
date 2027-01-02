/** Fetch-on-mount state for the pages: SWR cache with in-flight deduplication and fan-out, abort on key change, visibility-aware polling, and scoped live refetches. */
import { useCallback, useEffect, useRef, useState } from "react";
import { LIFECYCLE_KINDS } from "../live";
import { useSession } from "./session";

export interface QueryState<T> {
	data: T | undefined;
	error: unknown;
	loading: boolean;
	refetch: () => void;
}

export type LiveOption = boolean | { threadId?: string; kinds?: readonly string[] };

export interface QueryOptions {
	/** `false`: no fetch (a hidden page). Default `true`. */
	enabled?: boolean;
	/** Poll this often while enabled and tab is visible. */
	refetchMs?: number;
	/** Refetch when the shared event stream reports a matching lifecycle event or reconnects. */
	live?: LiveOption;
}

/** Bursts of events (a turn finishing emits several) become one refetch. */
const LIVE_DEBOUNCE_MS = 250;
/** Shared in-memory SWR cache across mounted pages so tab switches paint immediately with zero skeleton flash. */
const SWR_CACHE = new Map<string, unknown>();
const MAX_CACHE_ENTRIES = 64;

interface InFlightEntry {
	epoch: number;
	controller: AbortController;
	refCount: number;
	promise: Promise<unknown>;
}

const IN_FLIGHT = new Map<string, InFlightEntry>();
const CACHE_LISTENERS = new Map<string, Set<(data: unknown) => void>>();
let cacheEpoch = 0;

/** Clears cached query data and aborts in-flight requests on sign-out or session switch. */
export function clearQueryCache(): void {
	cacheEpoch++;
	SWR_CACHE.clear();
	for (const entry of IN_FLIGHT.values()) entry.controller.abort();
	IN_FLIGHT.clear();
}

function readCache<T>(keyId: string): T | undefined {
	return SWR_CACHE.has(keyId) ? (SWR_CACHE.get(keyId) as T) : undefined;
}

function writeCache(keyId: string, data: unknown): void {
	SWR_CACHE.delete(keyId);
	SWR_CACHE.set(keyId, data);
	if (SWR_CACHE.size > MAX_CACHE_ENTRIES) {
		const oldest = SWR_CACHE.keys().next().value;
		if (oldest !== undefined) SWR_CACHE.delete(oldest);
	}
	const listeners = CACHE_LISTENERS.get(keyId);
	if (listeners) {
		for (const listener of [...listeners]) listener(data);
	}
}

function subscribeCache(keyId: string, listener: (data: unknown) => void): () => void {
	let set = CACHE_LISTENERS.get(keyId);
	if (!set) {
		set = new Set();
		CACHE_LISTENERS.set(keyId, set);
	}
	set.add(listener);
	return () => {
		set.delete(listener);
		if (set.size === 0) CACHE_LISTENERS.delete(keyId);
	};
}

function fetchShared<T>(
	keyId: string,
	fetcher: (signal: AbortSignal) => Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	const epoch = cacheEpoch;
	let entry = IN_FLIGHT.get(keyId);
	if (!entry || entry.epoch !== epoch) {
		const controller = new AbortController();
		const promise = fetcher(controller.signal).then(
			data => {
				if (IN_FLIGHT.get(keyId) === entry) IN_FLIGHT.delete(keyId);
				if (epoch === cacheEpoch && !controller.signal.aborted) writeCache(keyId, data);
				return data;
			},
			(error: unknown) => {
				if (IN_FLIGHT.get(keyId) === entry) IN_FLIGHT.delete(keyId);
				throw error;
			},
		);
		entry = { epoch, controller, refCount: 0, promise };
		IN_FLIGHT.set(keyId, entry);
	}
	const active = entry;
	active.refCount++;
	let released = false;
	const release = (abortIfLast: boolean): void => {
		if (released) return;
		released = true;
		active.refCount--;
		if (abortIfLast && active.refCount <= 0) {
			if (IN_FLIGHT.get(keyId) === active) IN_FLIGHT.delete(keyId);
			active.controller.abort();
		}
	};
	const onAbort = (): void => release(true);
	signal.addEventListener("abort", onAbort, { once: true });
	return (active.promise as Promise<T>).finally(() => {
		signal.removeEventListener("abort", onAbort);
		release(false);
	});
}

interface Settled<T> {
	key: string;
	data: T | undefined;
	error: unknown;
	loading: boolean;
}

/** `error`'s message, or a fallback for a thrown value that is not an `Error`. */
export function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function useQuery<T>(
	key: readonly unknown[],
	fetcher: (signal: AbortSignal) => Promise<T>,
	options: QueryOptions = {},
): QueryState<T> {
	const { enabled = true, refetchMs, live: refetchOnLive = false } = options;
	const { live } = useSession();
	const keyId = JSON.stringify(key);
	const fetcherRef = useRef(fetcher);
	fetcherRef.current = fetcher;
	const [result, setResult] = useState<Settled<T>>(() => {
		const cached = readCache<T>(keyId);
		return { key: keyId, data: cached, error: undefined, loading: cached === undefined };
	});
	const requestRef = useRef<(() => void) | null>(null);
	const refetch = useCallback(() => requestRef.current?.(), []);

	// Sync cache updates broadcast by sibling consumers sharing the same query key.
	useEffect(() => {
		return subscribeCache(keyId, data => {
			setResult(previous => ({
				key: keyId,
				data: data as T,
				error: undefined,
				loading: previous.key === keyId ? previous.loading : false,
			}));
		});
	}, [keyId]);

	useEffect(() => {
		if (!enabled) return;
		const controller = new AbortController();
		let inFlight = false;
		let pending = false;
		const settled = (): void => {
			inFlight = false;
			if (!pending || controller.signal.aborted) return;
			pending = false;
			run();
		};
		const run = (): void => {
			inFlight = true;
			const cached = readCache<T>(keyId);
			setResult(previous => ({
				key: keyId,
				data: previous.key === keyId ? previous.data : cached,
				error: previous.key === keyId ? previous.error : undefined,
				loading: true,
			}));
			fetchShared(keyId, fetcherRef.current, controller.signal).then(
				data => {
					if (!controller.signal.aborted) setResult({ key: keyId, data, error: undefined, loading: false });
					settled();
				},
				(error: unknown) => {
					if (!controller.signal.aborted) {
						setResult(previous => ({ key: keyId, data: previous.key === keyId ? previous.data : cached, error, loading: false }));
					}
					settled();
				},
			);
		};
		requestRef.current = () => {
			if (inFlight) pending = true;
			else run();
		};
		run();
		return () => {
			controller.abort();
			requestRef.current = null;
		};
	}, [keyId, enabled]);

	// Visibility-aware polling: pause while tab is backgrounded, refresh immediately when returning.
	useEffect(() => {
		if (!enabled || refetchMs === undefined) return;
		const tick = () => {
			if (!document.hidden) refetch();
		};
		const onVis = () => {
			if (!document.hidden) refetch();
		};
		const timer = window.setInterval(tick, refetchMs);
		document.addEventListener("visibilitychange", onVis);
		return () => {
			window.clearInterval(timer);
			document.removeEventListener("visibilitychange", onVis);
		};
	}, [enabled, refetchMs, refetch]);

	const liveThreadId = typeof refetchOnLive === "object" ? refetchOnLive.threadId : undefined;
	const liveKindsKey = typeof refetchOnLive === "object" && refetchOnLive.kinds ? refetchOnLive.kinds.join(",") : "";
	const liveEnabled = refetchOnLive !== false;

	useEffect(() => {
		if (!enabled || !liveEnabled) return;
		const allowedKinds = liveKindsKey === "" ? null : new Set(liveKindsKey.split(","));
		let timer: number | undefined;
		const schedule = (): void => {
			window.clearTimeout(timer);
			timer = window.setTimeout(refetch, LIVE_DEBOUNCE_MS);
		};
		const stopEvents = live.subscribe(event => {
			if (liveThreadId !== undefined && event.thread !== liveThreadId) return;
			if ("deleted" in event) {
				schedule();
				return;
			}
			if (allowedKinds !== null) {
				if (allowedKinds.has(event.kind)) schedule();
			} else if (LIFECYCLE_KINDS[event.kind] === true) {
				schedule();
			}
		});
		const stopReconnects = live.onReconnect(schedule);
		return () => {
			window.clearTimeout(timer);
			stopEvents();
			stopReconnects();
		};
	}, [enabled, liveEnabled, liveThreadId, liveKindsKey, live, refetch]);

	const current = result.key === keyId;
	const fallback = current ? result.data : readCache<T>(keyId);
	return {
		data: fallback,
		error: current ? result.error : undefined,
		loading: enabled && (!current || result.loading),
		refetch,
	};
}

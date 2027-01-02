// MIT License. Copyright (c) 2025-2026 Can Bölük, 2026 Stencil Labs, Inc. Vendored from @oh-my-pi/omp-stats; see kit/LICENSE.
import { type RefObject, useLayoutEffect, useRef, useState } from "react";

/** Track an element's content width (ResizeObserver). Returns 0 until measured. */
export function useWidth<T extends HTMLElement>(): [RefObject<T | null>, number] {
	const ref = useRef<T | null>(null);
	const [width, setWidth] = useState(0);
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		setWidth(el.clientWidth);
		const observer = new ResizeObserver(entries => {
			const next = Math.round(entries[0]?.contentRect.width ?? 0);
			// Ignore 0 when the parent page is hidden (`<div hidden>`) so returning to the tab never flashes blank charts.
			if (next === 0) return;
			setWidth(prev => (prev === next ? prev : next));
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, []);
	return [ref, width];
}

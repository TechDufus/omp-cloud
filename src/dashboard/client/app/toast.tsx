/** Lightweight non-blocking toast notifications for dashboard actions (copy, send, stop, save, errors). */
import { createContext, type ReactNode, useCallback, useContext, useEffect, useState } from "react";

export type ToastTone = "ok" | "bad" | "info";

interface ToastItem {
	id: number;
	text: string;
	tone: ToastTone;
}

interface ToastApi {
	push(text: string, tone?: ToastTone): void;
}

const ToastContext = createContext<ToastApi>({ push: () => {} });
const externalListeners = new Set<(text: string, tone: ToastTone) => void>();

let nextToastId = 1;
const TOAST_MS = 2600;

export function ToastProvider({ children }: { children: ReactNode }) {
	const [items, setItems] = useState<ToastItem[]>([]);

	const push = useCallback((text: string, tone: ToastTone = "info") => {
		const id = nextToastId++;
		setItems(prev => [...prev.slice(-3), { id, text, tone }]);
		setTimeout(() => {
			setItems(prev => prev.filter(item => item.id !== id));
		}, TOAST_MS);
	}, []);

	useEffect(() => {
		externalListeners.add(push);
		return () => {
			externalListeners.delete(push);
		};
	}, [push]);

	return (
		<ToastContext.Provider value={{ push }}>
			{children}
			{items.length > 0 && (
				<div className="toast-stack" role="status" aria-live="polite">
					{items.map(item => (
						<div key={item.id} className="toast-item" data-tone={item.tone}>
							{item.text}
						</div>
					))}
				</div>
			)}
		</ToastContext.Provider>
	);
}

export function useToast(): ToastApi {
	return useContext(ToastContext);
}

export function emitToast(text: string, tone: ToastTone = "info"): void {
	for (const listener of externalListeners) listener(text, tone);
}

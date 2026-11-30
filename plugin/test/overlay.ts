/**
 * Test helpers for views shown through `ctx.ui.custom`: a host that builds the view, and a key press on its root.
 */

import type { UiNode } from "@oh-my-pi/pi-tui";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import type { FakeHostOptions } from "./fakes";

/** Presses key `id` on the view's root, the way the host delivers a key to the view it focuses; whether the view took it. */
export function press(view: UiNode, id: string): boolean {
	return view.handlers.onKey?.({ id, kind: "press", raw: id }) ?? false;
}

/** A host `custom` that builds the view, hands it to `act` and resolves with what the view's `done` got; `seen` collects each call's options. */
export function overlayHost(act: (view: UiNode) => Promise<void> | void, seen: unknown[] = []): FakeHostOptions["custom"] {
	return (async (factory: (...a: unknown[]) => unknown, options: unknown) => {
		seen.push(options);
		const { promise, resolve } = Promise.withResolvers<unknown>();
		const view = (await factory({ requestRender() {}, size: () => ({ columns: 120, rows: 40 }) }, PLAIN_THEME, {}, resolve)) as UiNode;
		await act(view);
		return await promise;
	}) as never;
}

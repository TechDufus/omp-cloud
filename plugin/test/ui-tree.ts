/**
 * Test helpers for the plugin's pi-tui views: a built tree read back as plain data, and painted the way a plain terminal
 * paints it.
 */

import type { UiNode } from "@oh-my-pi/pi-tui";
import { plainRows } from "@oh-my-pi/pi-tui/testing/cells";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";

/** A node as data: its kind, its resolved props, its children and its identity (what a test compares). */
export interface Tree {
	k: string;
	p?: Readonly<Record<string, unknown>>;
	c?: Tree[];
	key?: string;
}

/** `built` read back as data, every accessor read once; empty props and children are left out. */
export function tree(built: UiNode): Tree {
	const out: Tree = { k: built.kind };
	const props = built.props() as Readonly<Record<string, unknown>>;
	if (Object.keys(props).length > 0) out.p = props;
	const children = built.children();
	if (children.length > 0) out.c = children.map(tree);
	const key = built.key();
	if (key !== undefined) out.key = key;
	return out;
}

/** Every node of `t`, depth first, the root included. */
export function walk(t: Tree): Tree[] {
	return [t, ...(t.c ?? []).flatMap(walk)];
}

/** The first node of `t` whose `role` prop is `role`. */
export function byRole(t: Tree, role: string): Tree | undefined {
	return walk(t).find(n => n.p?.role === role);
}

/** `built` painted at `width` with the plain theme, as text rows without styling. */
export function paint(built: UiNode, width = 100): string[] {
	return plainRows(renderBlock(built, width, { theme: PLAIN_THEME }).rows);
}

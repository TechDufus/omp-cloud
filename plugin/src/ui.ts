/**
 * Node builders over the host's `@oh-my-pi/pi-tui` (omp 19.2 and newer), so the plugin's views read as a tree instead of
 * `jsx()` calls with attribute objects. Every view the plugin hands omp (a card, a widget, the hub, a tool card) is a tree of
 * {@link UiNode}s: a Tern terminal draws the nodes natively and a plain terminal paints them with pi-tui's painters, so one
 * tree serves both. `props.key` and `props.ref` are the wire props `key` and `ref` (pi-tui's `propKey`/`propRef`); the
 * `key` argument is the node's identity among its siblings, which keeps its id and terminal-side view state across a rebuild.
 * Handlers (`onAction`, `onActivate`, `onToggle`, `onKey`, …) ride in `on`: an event bubbles from the node it names to the
 * nearest node with a handler for it.
 */

import { jsx, type JSXNode, nativeRendering, nativeSupports, type UiHandlers, UiNode } from "@oh-my-pi/pi-tui";
import type { TspButtonProps, TspKind, TspPropNode, TspProps, TspSpan, TspText, TspTone } from "@oh-my-pi/pi-wire";

export type { JSXNode, TspSpan, TspText, UiHandlers, UiNode };

/** A child slot: a node, a list of them, or an accessor (a region that rebuilds when a signal it read changes). */
export type Child = JSXNode;

/** A node of kind `k`: its wire props, its children and its identity among its siblings. */
export function node<K extends TspKind>(k: K, p?: TspProps<K>, c?: Child, key?: string, on?: UiHandlers): UiNode {
	const attrs: Record<string, unknown> = {};
	if (p) {
		for (const [name, value] of Object.entries(p)) {
			if (value === undefined) continue;
			if (name === "key") attrs.propKey = value;
			else if (name === "ref") attrs.propRef = value;
			else attrs[name] = value;
		}
	}
	if (c !== undefined) attrs.children = c;
	if (on) Object.assign(attrs, on);
	const built = jsx(k, attrs, key);
	if (!(built instanceof UiNode)) throw new TypeError(`ui: ${k} did not build a node`);
	return built;
}

/** One styled span; `s` is a space-separated list of semantic or theme tokens. */
export function span(t: string, s?: string, extra?: Omit<TspSpan, "t" | "s">): TspSpan {
	return s === undefined && extra === undefined ? { t } : { t, ...(s === undefined ? {} : { s }), ...extra };
}

/** Plain or styled text. */
export function text(content: TspText, p?: Omit<TspProps<"text">, "text" | "spans">, key?: string): UiNode {
	return typeof content === "string" ? node("text", { ...p, text: content }, undefined, key) : node("text", { ...p, spans: content }, undefined, key);
}

/** Vertical stack. */
export function col(c: Child, p?: TspProps<"col">, key?: string, on?: UiHandlers): UiNode {
	return node("col", p, c, key, on);
}

/** Horizontal flex row. */
export function row(c: Child, p?: TspProps<"row">, key?: string, on?: UiHandlers): UiNode {
	return node("row", p, c, key, on);
}

/** Card with an optional header, status and collapsible body. */
export function card(p: TspProps<"card">, c: Child, key?: string, on?: UiHandlers): UiNode {
	return node("card", p, c, key, on);
}

/** Markdown source in omp's dialect. */
export function md(source: string, p?: Omit<TspProps<"md">, "text">, key?: string): UiNode {
	return node("md", { ...p, text: source }, undefined, key);
}

/** Highlighted code. */
export function code(source: string, p?: Omit<TspProps<"code">, "text">, key?: string): UiNode {
	return node("code", { ...p, text: source }, undefined, key);
}

/** A mounted, empty, invisible node, for a view that draws nothing yet. */
export function empty(key?: string): UiNode {
	return node("col", { hidden: true }, undefined, key);
}

/** A `kv` grid from label/value pairs with muted labels, skipping empty values; undefined when nothing is left. */
export function kv(pairs: readonly (readonly [string, TspText | undefined])[], p?: Omit<TspProps<"kv">, "items">, key?: string): UiNode | undefined {
	const items: { k: TspText; v: TspText }[] = [];
	for (const [label, value] of pairs) {
		if (value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) continue;
		items.push({ k: [span(label, "muted")], v: value });
	}
	return items.length > 0 ? node("kv", { ...p, items }, undefined, key) : undefined;
}

/** One list `item`, keyed by the value select/activate events report back. */
export function item(key: string, p: TspProps<"item">): UiNode {
	return node("item", p, undefined, key);
}

/** A `list` of items. */
export function list(items: Child, p?: TspProps<"list">, key?: string, on?: UiHandlers): UiNode {
	return node("list", p, items, key, on);
}

/** Terminal-clocked elapsed counter: `age` ms already elapsed; `stopped` freezes it there. */
export function elapsed(age: number, stopped?: boolean, key?: string): UiNode {
	const ms = Math.max(0, Math.round(age));
	return node("elapsed", stopped ? { age: ms, stopped: ms, format: "short" } : { age: ms, format: "short" }, undefined, key);
}

/** Keycap for one key id (`"ctrl+o"` → keys `["ctrl", "o"]`); the terminal draws platform glyphs. A literal `+` key survives. */
export function kbd(key: string, nodeKey?: string): UiNode {
	const keys = key === "+" ? ["+"] : key.endsWith("++") ? [...key.slice(0, -2).split("+"), "+"] : key.split("+");
	return node("kbd", { keys: keys.filter(part => part.length > 0) }, undefined, nodeKey);
}

/** Options for {@link actionButton}, matching omp's `ActionButton`. */
export interface ActionButtonOptions {
	/** Action id emitted in `onAction` when clicked (or `"open"`/`"copy"` for terminal-handled actions). */
	id: string;
	label: string;
	/** Sibling key; defaults to `id`. */
	nodeKey?: string;
	/** Tooltip; defaults to `label`. */
	title?: string;
	tone?: TspTone;
	variant?: TspButtonProps["variant"];
	/** Shortcut keycaps (e.g. `["escape"]`, `["r"]`). */
	keys?: readonly string[];
	icon?: string;
	href?: string;
	disabled?: boolean | string;
	busy?: boolean;
	/** Override button-kind selection; defaults to `!nativeRendering() || nativeSupports("button")`. */
	asButton?: boolean;
}

/**
 * Clickable button matching omp's `ActionButton` (`role: "omp.btn"`): a `button` node in Tern (when supported) and
 * plain terminals, falling back to a styled `row` on older Tern builds that do not know `button`.
 */
export function actionButton(o: ActionButtonOptions): UiNode {
	const key = o.nodeKey ?? o.id;
	const disabled = o.disabled !== undefined && o.disabled !== false;
	const tone: TspTone | undefined = disabled ? "muted" : o.tone;
	const variant = o.variant ?? (tone === "accent" ? "primary" : tone === "error" ? "danger" : undefined);
	const keycap = o.keys && o.keys.length > 0 ? o.keys : undefined;
	const useButton = o.asButton ?? (!nativeRendering() || nativeSupports("button"));
	if (useButton) {
		return node(
			"button",
			{
				role: "omp.btn",
				text: o.label,
				actions: disabled ? undefined : { click: o.id },
				title: o.title ?? o.label,
				...(keycap ? { keys: keycap } : {}),
				...(o.icon ? { icon: o.icon } : {}),
				...(variant ? { variant } : {}),
				...(tone ? { tone } : {}),
				...(disabled ? { disabled: o.disabled } : {}),
				...(o.busy ? { busy: true } : {}),
				...(o.href ? { href: o.href } : {}),
			},
			undefined,
			key,
		);
	}
	return row(
		compact([
			o.busy ? node("spinner", { style: "dots" }) : undefined,
			text(o.label, { wrap: "none" }),
			o.icon ? node("icon", { name: o.icon }) : undefined,
			keycap ? node("kbd", { keys: keycap }) : undefined,
		]),
		{
			role: "omp.btn",
			gap: "xs",
			align: "center",
			actions: disabled ? undefined : { click: o.id },
			title: o.title ?? o.label,
			...(tone ? { tone } : {}),
			...(o.href ? { href: o.href } : {}),
		},
		key,
	);
}

/** Drawing TSP cannot express, as rows at a width (a `rows` node in Tern). No row may exceed `width`. */
export function canvas(paint: (width: number) => readonly string[], key?: string): UiNode {
	const built = jsx("canvas", { paint }, key);
	if (!(built instanceof UiNode)) throw new TypeError("ui: canvas did not build a node");
	return built;
}

/**
 * A built tree as the node tree a prop carries (a `hovercard`): plain nodes, read once, since nothing reconciles inside a
 * prop. A `canvas` has no wire form there and is left out.
 */
export function propNode(built: UiNode): TspPropNode {
	const out: { k: TspKind; p?: object; c?: TspPropNode[]; key?: string } = { k: built.kind as TspKind };
	const props = built.props();
	if (Object.keys(props).length > 0) out.p = props;
	const children = built.children().filter(child => child.kind !== "canvas");
	if (children.length > 0) out.c = children.map(propNode);
	const key = built.key();
	if (key !== undefined) out.key = key;
	return out as TspPropNode;
}

/** Stable node key for an arbitrary identity string; keys join into `/` keypaths, so identities are hashed. */
export function stableKey(identity: string): string {
	return Bun.hash(identity).toString(36);
}

/** Drop absent entries (`undefined`, `null`, `false`) from a child list. */
export function compact<T>(items: readonly (T | undefined | null | false)[]): T[] {
	const out: T[] = [];
	for (const entry of items) if (entry !== undefined && entry !== null && entry !== false) out.push(entry);
	return out;
}

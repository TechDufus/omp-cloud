/** `/cloud devices`, `/cloud devices revoke`, `/cloud devices access` and `/cloud disconnect`. */

import { rm } from "node:fs/promises";
import { CloudClient, type ClientTuning } from "./api";
import { CloudError } from "./errors";
import { noticeCard, type NoticeCard, type NoticeTable } from "./cards";
import { span } from "./ui";
import type { PairedConnection } from "./connection";
import { formatAge, plural } from "./format";
import { pinnedFetch } from "./transport";
import { UserError, type Device, type DeviceAccess, type HostUi } from "./types";

type DevicesApi = Pick<CloudClient, "devices" | "revokeDevice">;
type AccessApi = Pick<CloudClient, "devices" | "setDeviceAccess">;

function errorText(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

/** The paired devices as a card: one row each, the caller's own marked. */
export function devicesCard(devices: readonly Device[], now: number): NoticeCard {
	const lines: string[] = [];
	const rows: NoticeTable["rows"] = [];
	for (const d of devices) {
		// formatAge says "now" under a minute and "" for an unreadable time; both read as "just now" here.
		const seenAge = formatAge(d.lastSeenAt, now);
		const pairedAge = formatAge(d.createdAt, now);
		const seenShort = d.lastSeenAt === "" ? "never" : seenAge === "" || seenAge === "now" ? "just now" : `${seenAge} ago`;
		const seen = d.lastSeenAt === "" ? "never seen" : `seen ${seenShort}${d.lastSeenAddress ? ` from ${d.lastSeenAddress}` : ""}`;
		const pairedShort = pairedAge === "" || pairedAge === "now" ? "just now" : `${pairedAge} ago`;
		const paired = `paired ${pairedShort}`;
		lines.push(`${d.name}${d.current ? " (this device)" : ""} · ${d.access === "full" ? "full access" : "threads only"} · ${d.platform} · ${d.id.slice(0, 8)} · ${paired} from ${d.pairedFrom} · ${seen}`);
		rows.push({
			id: d.id,
			cells: {
				device: d.current ? [span(d.name, "strong"), span("  this device", "accent")] : [span(d.name, "strong")],
				access: [span(d.access === "full" ? "full access" : "threads only", d.access === "full" ? "accent" : "muted")],
				platform: d.platform,
				id: [span(d.id.slice(0, 8), "mono dim")],
				seen: [span(seenShort, d.lastSeenAt === "" ? "dim" : "muted")],
			},
		});
	}
	if (lines.length === 0) {
		lines.push("no devices are paired; /cloud pair on the server machine adds one");
		return noticeCard("", `Paired devices (${devices.length})`, lines, "", {
			notes: [{ text: "No devices are paired; /cloud pair on the server machine adds one.", tone: "muted" }],
		});
	}
	const table: NoticeTable = {
		cols: [
			{ id: "device", head: "Device", grow: 1, priority: 5 },
			{ id: "access", head: "Access", priority: 4 },
			{ id: "platform", head: "Platform", priority: 2 },
			{ id: "id", head: "ID", priority: 1 },
			{ id: "seen", head: "Last seen", align: "end", priority: 3 },
		],
		rows,
	};
	return noticeCard("", `Paired devices (${devices.length})`, lines, "", { table });
}

/** The one device `target` names: a name (any case), else a unique id prefix. */
export function resolveDevice(target: string, devices: readonly Device[]): Device {
	const wanted = target.trim();
	const byName = devices.filter(d => d.name.toLowerCase() === wanted.toLowerCase());
	const hits = byName.length > 0 ? byName : devices.filter(d => d.id.startsWith(wanted));
	const [only] = hits;
	if (hits.length === 1 && only) return only;
	if (hits.length > 1) throw new UserError(`☁ "${wanted}" matches several devices: ${hits.map(d => `${d.name} (${d.id.slice(0, 8)})`).join(", ")}`);
	throw new UserError(`☁ no device matches "${wanted}"; /cloud devices lists them`);
}

/** Revokes the device `target` names, after the user confirms, and says which of its threads still run. */
export async function runRevoke(api: DevicesApi, ui: Pick<HostUi, "notify" | "confirm">, target: string): Promise<void> {
	const device = resolveDevice(target, (await api.devices()));
	if (device.current) throw new UserError("☁ that is this machine's own device; /cloud disconnect removes it");
	if (!(await ui.confirm("Revoke device", `Revoke ${device.name}? Its token stops working at once and its open connections end.`))) return;
	const revoked = await api.revokeDevice(device.id);
	const lines = [`☁ revoked ${revoked.device.name || device.name}`];
	if (revoked.runningThreads.length > 0) {
		lines.push(`  ${plural(revoked.runningThreads.length, "thread")} it started still run: ${revoked.runningThreads.join(", ")} (/cloud stop <id> ends one)`);
	}
	ui.notify(lines.join("\n"), "info");
}

/**
 * Sets the access level of the device `target` names. Only demoting the device this connection runs on asks first:
 * that connection loses the right to change anything else at once. `thisDeviceId` is the paired device's id (undefined
 * for the owner token); the device the service marks `current` counts as well.
 */
export async function runAccess(api: AccessApi, ui: Pick<HostUi, "notify" | "confirm">, target: string, access: DeviceAccess, thisDeviceId?: string): Promise<void> {
	const device = resolveDevice(target, await api.devices());
	const isThis = device.current || device.id === thisDeviceId;
	if (isThis && access === "threads" && !(await ui.confirm("Change access", "This device loses full access now"))) return;
	const changed = await api.setDeviceAccess(device.id, access);
	const name = changed.name || device.name;
	ui.notify(`☁ ${name} now has ${access === "full" ? "full access" : "threads-only access"}`, "info");
}

export interface DisconnectDeps {
	connectionFile: string;
	paired: PairedConnection;
	ui: Pick<HostUi, "notify" | "confirm">;
	force: boolean;
	/** Stops the dashboard forwarder, whose device token is about to be gone. */
	stopForwarder(): void;
	/** The client's retry schedule; a test seam. */
	tuning?: ClientTuning;
}

/**
 * Revokes this machine's own device, then deletes the connection file and stops the dashboard forwarder. When the
 * service cannot be reached the file stays, unless `force`: then it goes anyway and the token stays valid on the
 * server until the owner revokes the device there. True when the connection was removed, false when the user declined.
 */
export async function runDisconnect(d: DisconnectDeps): Promise<boolean> {
	const { paired, ui } = d;
	if (!(await ui.confirm("Disconnect", `Revoke this device (${paired.device.name}) on the server and forget the connection?`))) return false;
	const client = new CloudClient(`https://${paired.server.addresses[0] ?? ""}`, paired.token, pinnedFetch(paired.server), d.tuning);
	const notes: string[] = [];
	try {
		await client.revokeDevice(paired.device.id);
		notes.push(`revoked ${paired.device.name} on the server`);
	} catch (e) {
		if (e instanceof CloudError && (e.status === 401 || e.status === 404)) {
			notes.push("the server had already revoked this device");
		} else if (!d.force) {
			throw new UserError(
				`☁ could not revoke this device on the server (${errorText(e)}); the connection is kept. /cloud disconnect --force forgets it anyway, and the token then stays valid until the owner revokes ${paired.device.name} on the server machine`,
			);
		} else {
			notes.push(`could not reach the server (${errorText(e)}): the token of ${paired.device.name} stays valid until it is revoked from the server machine`);
		}
	}
	await rm(d.connectionFile, { force: true });
	d.stopForwarder();
	ui.notify(["☁ disconnected", ...notes.map(n => `  ${n}`)].join("\n"), notes.some(n => n.startsWith("could not")) ? "warning" : "info");
	return true;
}

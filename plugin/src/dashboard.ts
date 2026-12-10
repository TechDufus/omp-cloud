/**
 * `/cloud dashboard`: mints a one-time sign-in link to the dashboard (or a local code on a paired connection's loopback
 * forwarder) and opens it the way omp's `/stats` does — in a Tern browser block docked beside omp's pane when running in
 * Tern, falling back to the system browser elsewhere. The link carries a one-time code in its fragment, never the API token.
 */

import * as ternUserPage from "@oh-my-pi/pi-coding-agent/tools/browser/tern/user-page";
import { openPath } from "@oh-my-pi/pi-coding-agent/utils/open";
import type { CloudClient } from "./api";
import { CloudError } from "./errors";
import type { DashboardForwarder } from "./forwarder";
import { UserError, type DashboardLink } from "./types";

export type DashboardApi = Pick<CloudClient, "createDashboardLink">;

/** One opened Tern browser block handed to the user; only `disconnect` is needed once it opens. */
export interface OpenedTernPage {
	disconnect(): void;
}

export type TernOpener = (url: string, how: "beside" | "below" | "over") => Promise<OpenedTernPage | null>;

export interface OpenDashboardOptions {
	env?: Record<string, string | undefined>;
	openBrowser?: (url: string) => void;
	/** Test seam; defaults to omp's `openTernPage` when `env` names a Tern pane. */
	openTern?: TernOpener;
}

/** The dashboard's address without its one-time `#<code>` fragment, safe to keep in the transcript. */
export function dashboardBaseUrl(url: string): string {
	try {
		const parsed = new URL(url);
		parsed.hash = "";
		return parsed.pathname === "/" && parsed.search === "" ? parsed.origin : parsed.href;
	} catch {
		return url.split("#", 1)[0] ?? url;
	}
}

/** What to show outside omp's interactive TUI for a minted link. */
export function dashboardLines(link: DashboardLink): string[] {
	return [`☁ dashboard: ${link.url}`, "  one use, valid 60 s"];
}

/** Mints a local one-time code on a paired connection's loopback forwarder. */
export function mintForwardedDashboard(forwarder: Pick<DashboardForwarder, "origin" | "mintCode">): DashboardLink {
	const { code, expiresAt } = forwarder.mintCode();
	return { url: `${forwarder.origin}/#${code}`, expiresAt };
}

/** Mints a one-time sign-in link from the service. Throws a {@link UserError} when the service has no dashboard. */
export async function mintDashboardLink(api: DashboardApi): Promise<DashboardLink> {
	try {
		return await api.createDashboardLink();
	} catch (e) {
		if (e instanceof CloudError && e.status === 404) {
			throw new UserError("☁ the service has no dashboard: add a dashboard section (listen) to its service.json");
		}
		throw e;
	}
}

/**
 * Opens `url` the way omp's `/stats` does: in a Tern browser block docked beside omp's pane when running in Tern,
 * falling back to the system browser outside Tern or when Tern cannot open the page.
 */
export async function openDashboardPage(url: string, opts: OpenDashboardOptions = {}): Promise<"tern" | "browser"> {
	const env = opts.env ?? process.env;
	const openBrowser = opts.openBrowser ?? openPath;
	const inTern = Boolean(env.TERN_PANE_SOCKET?.trim() && env.TERN_PANE?.trim());
	const openTern: TernOpener | undefined = opts.openTern ?? (inTern && typeof ternUserPage.openTernPage === "function" ? ternUserPage.openTernPage : undefined);
	if (openTern) {
		const page = await openTern(url, "beside").catch(() => null);
		if (page) {
			page.disconnect();
			return "tern";
		}
	}
	openBrowser(url);
	return "browser";
}

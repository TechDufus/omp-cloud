import { type Caller, OWNER_CALLER } from "../server/auth";
import { type DashboardSessions, sessionIdOf } from "./session";

/** The header every mutating request must carry: a cross-origin page cannot add it without a CORS preflight, which this listener never grants. */
export const DASHBOARD_HEADER = "x-omp-dashboard";

/** Extra `Host` values and origins (from `dashboard.url`) accepted in addition to loopback hosts. */
export interface GuardPolicy {
	/** Lowercase `host[:port]` values a request's `Host` header may carry. */
	hosts: ReadonlySet<string>;
	/** Lowercase origins (`scheme://host[:port]`) an `Origin` header may carry. */
	origins: ReadonlySet<string>;
}

/** Whether `host` (already lowercased) is `127.0.0.1`, `localhost` or `[::1]` with a valid TCP port (1–65535). */
export function isLoopbackHost(host: string): boolean {
	const match = /^(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})$/.exec(host);
	if (match === null) return false;
	const port = Number(match[1]);
	return port >= 1 && port <= 65535;
}

/**
 * The policy of the dashboard listener: any loopback host with a valid port is always accepted (so loopback proxies
 * such as Tern Remote and SSH port forwards work), plus the host and origin of the configured `url` when set.
 */
export function guardPolicy(url?: string): GuardPolicy {
	const hosts = new Set<string>();
	const origins = new Set<string>();
	if (url !== undefined) {
		const parsed = new URL(url);
		hosts.add(parsed.host.toLowerCase());
		origins.add(parsed.origin.toLowerCase());
	}
	return { hosts, origins };
}

function refuse(status: number, message: string): Response {
	return Response.json({ error: message }, { status });
}

function originHostOf(origin: string): string | null {
	try {
		return new URL(origin).host.toLowerCase();
	} catch {
		return null;
	}
}

/**
 * The refusal for a request that does not look like the dashboard's own page talking, or null to go on. In order:
 * the `Host` must be loopback with a port or a configured `url` host (DNS rebinding), `Sec-Fetch-Site` must be
 * `same-origin` or `none` (a page on another loopback port is same-site, so SameSite cookies alone do not stop it),
 * a present `Origin` must be `http://<Host>` (for loopback) or a configured `url` origin matching `Host`, and
 * anything but GET and HEAD needs `X-Omp-Dashboard: 1`.
 */
export function checkRequest(req: Request, policy: GuardPolicy): Response | null {
	const host = req.headers.get("host")?.toLowerCase() ?? "";
	const loopback = isLoopbackHost(host);
	if (!loopback && !policy.hosts.has(host)) return refuse(421, "unexpected host");
	const site = req.headers.get("sec-fetch-site");
	if (site !== null && site !== "same-origin" && site !== "none") return refuse(403, "cross-site request refused");
	const origin = req.headers.get("origin");
	if (origin !== null) {
		const lower = origin.toLowerCase();
		if (!((loopback && lower === `http://${host}`) || (policy.origins.has(lower) && originHostOf(lower) === host))) {
			return refuse(403, "cross-site request refused");
		}
	}
	if (req.method !== "GET" && req.method !== "HEAD" && req.headers.get(DASHBOARD_HEADER) !== "1") {
		return refuse(403, `${DASHBOARD_HEADER} header required`);
	}
	return null;
}

/** The owner's caller when the request carries a live session cookie (which extends the session), else null. */
export function sessionCaller(req: Request, sessions: DashboardSessions): Caller | null {
	const id = sessionIdOf(req);
	return id !== null && sessions.resolveSession(id) ? OWNER_CALLER : null;
}

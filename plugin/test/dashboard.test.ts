import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { CloudClient } from "../src/api";
import { dashboardBaseUrl, mintDashboardLink, openDashboardPage } from "../src/dashboard";
import { UserError } from "../src/types";
import { helpLines } from "../src/watch";
import { Cloud } from "../src/verbs";
import { cloudEnv, fakeHost, fakePi } from "./fakes";
import { cleanup } from "./helpers";

afterEach(cleanup);

const LINK = "http://127.0.0.1:8081/#c0de";
const BASE = "http://127.0.0.1:8081";

let server: Bun.Server<undefined>;
let origin = "";
/** Each request the fake service saw: `METHOD path` and the bearer it carried. */
let seen: { request: string; authorization: string | null }[] = [];
/** The service's answer to `POST /api/v1/dashboard/links`. */
let reply: () => Response;

beforeAll(() => {
	server = Bun.serve({
		port: 0,
		fetch: req => {
			const url = new URL(req.url);
			seen.push({ request: `${req.method} ${url.pathname}`, authorization: req.headers.get("authorization") });
			if (req.method === "POST" && url.pathname === "/api/v1/dashboard/links") return reply();
			return Response.json({ error: "not found" }, { status: 404 });
		},
	});
	origin = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server.stop(true));

beforeEach(() => {
	seen = [];
	reply = () => Response.json({ url: LINK, expiresAt: "2026-10-20T00:01:00.000Z" }, { status: 201 });
});

describe("mintDashboardLink", () => {
	test("posts for a link with the bearer token", async () => {
		const link = await mintDashboardLink(new CloudClient(origin, "tok-secret"));

		expect(link).toEqual({ url: LINK, expiresAt: "2026-10-20T00:01:00.000Z" });
		expect(seen).toEqual([{ request: "POST /api/v1/dashboard/links", authorization: "Bearer tok-secret" }]);
	});

	test("a service without a dashboard says how to add one", async () => {
		reply = () => Response.json({ error: "the dashboard is not configured" }, { status: 404 });
		const err = await mintDashboardLink(new CloudClient(origin, "tok")).catch((e: unknown) => e);

		expect(err).toBeInstanceOf(UserError);
		expect((err as UserError).message).toContain("service.json");
	});

	test("other failures keep the service's message", async () => {
		reply = () => Response.json({ error: "unauthorized" }, { status: 401 });
		const err = await mintDashboardLink(new CloudClient(origin, "bad")).catch((e: unknown) => e);

		expect(err).not.toBeInstanceOf(UserError);
		expect((err as Error).message).toBe("unauthorized");
	});
});

describe("dashboardBaseUrl", () => {
	test("strips the one-time fragment and lone trailing slash while keeping subpaths", () => {
		expect(dashboardBaseUrl("http://127.0.0.1:8081/#c0de")).toBe("http://127.0.0.1:8081");
		expect(dashboardBaseUrl("http://127.0.0.1:8081/")).toBe("http://127.0.0.1:8081");
		expect(dashboardBaseUrl("https://cloud.example.com/dash/#c0de")).toBe("https://cloud.example.com/dash/");
		expect(dashboardBaseUrl("not-a-url#secret")).toBe("not-a-url");
	});
});

describe("openDashboardPage", () => {
	test("opens beside omp in Tern and disconnects the handle without calling the system browser", async () => {
		const ternCalls: [string, string][] = [];
		const browserCalls: string[] = [];
		let disconnected = 0;
		const where = await openDashboardPage(LINK, {
			openBrowser: url => void browserCalls.push(url),
			openTern: async (url, how) => {
				ternCalls.push([url, how]);
				return { disconnect: () => void disconnected++ };
			},
		});

		expect(where).toBe("tern");
		expect(ternCalls).toEqual([[LINK, "beside"]]);
		expect(disconnected).toBe(1);
		expect(browserCalls).toEqual([]);
	});

	test("falls back to the system browser when Tern returns null or throws", async () => {
		const browserCalls: string[] = [];
		expect(await openDashboardPage(LINK, { openBrowser: url => void browserCalls.push(url), openTern: async () => null })).toBe("browser");
		expect(
			await openDashboardPage(LINK, {
				openBrowser: url => void browserCalls.push(url),
				openTern: async () => {
					throw new Error("socket gone");
				},
			}),
		).toBe("browser");
		expect(browserCalls).toEqual([LINK, LINK]);
	});

	test("outside Tern (no TERN_PANE_SOCKET) goes straight to the system browser", async () => {
		const browserCalls: string[] = [];
		const where = await openDashboardPage(LINK, { env: {}, openBrowser: url => void browserCalls.push(url) });
		expect(where).toBe("browser");
		expect(browserCalls).toEqual([LINK]);
	});
});

describe("/cloud dashboard", () => {
	test("outside the interactive UI it prints the one-time link and opens no browser", async () => {
		const host = fakeHost({ cwd: tmpdir() });
		const pi = fakePi();
		const opened: string[] = [];
		const env = await cloudEnv(`url: ${origin}\ntoken: tok-secret\n`);
		await new Cloud(pi.pi, "/own", env, undefined, url => void opened.push(url)).handle("dashboard", { ...host.host, switchSession: async () => ({ cancelled: false }) });

		expect(host.notes).toEqual([[`☁ dashboard: ${LINK}\n  one use, valid 60 s`, "info"]]);
		expect(JSON.stringify(host.notes)).not.toContain("tok-secret");
		expect(opened).toEqual([]);
		expect(pi.sent).toEqual([]);
		expect(seen.map(s => s.request)).toEqual(["POST /api/v1/dashboard/links"]);
	});

	test("in the interactive TUI it opens beside omp in Tern (else browser) and posts a persistent card without a toast or code", async () => {
		const host = fakeHost({ cwd: tmpdir(), mode: "tui" });
		const pi = fakePi();
		const browserOpened: string[] = [];
		const ternOpened: [string, string][] = [];
		const env = await cloudEnv(`url: ${origin}\ntoken: tok-secret\n`);
		const cloud = new Cloud(pi.pi, "/own", env, undefined, url => void browserOpened.push(url), undefined, undefined, {
			openTern: async (url, how) => {
				ternOpened.push([url, how]);
				return { disconnect: () => {} };
			},
		});
		await cloud.handle("dashboard", { ...host.host, switchSession: async () => ({ cancelled: false }) });

		expect(ternOpened).toEqual([[LINK, "beside"]]);
		expect(browserOpened).toEqual([]);
		expect(host.notes).toEqual([]);
		expect(pi.sent).toHaveLength(1);
		expect(pi.sent[0]?.message.details).toMatchObject({ kind: "dashboard", url: BASE });
		expect(JSON.stringify(pi.sent)).not.toContain("#c0de");
		expect(JSON.stringify(pi.sent)).not.toContain("tok-secret");
	});

	test("help lists it", () => {
		expect(helpLines().some(line => line.startsWith("/cloud dashboard") && line.includes("sign-in link"))).toBe(true);
	});
});

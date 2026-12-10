import { describe, expect, test } from "bun:test";
import { resolveStartupSession, signInCodeFromHash } from "./client/app/startup";

describe("signInCodeFromHash", () => {
	test("extracts a sign-in code and ignores empty hashes and fragment routes", () => {
		expect(signInCodeFromHash("#abc123")).toBe("abc123");
		expect(signInCodeFromHash("")).toBe("");
		expect(signInCodeFromHash("#")).toBe("");
		expect(signInCodeFromHash("#/threads")).toBe("");
		expect(signInCodeFromHash("#/overview")).toBe("");
	});
});

describe("resolveStartupSession", () => {
	test("when already signed in, skips redeeming the one-time code so another attached window can use it", async () => {
		const redeemed: string[] = [];
		const result = await resolveStartupSession("one-time-code", {
			getSession: async () => ({ user: "owner" }),
			signIn: async ({ code }) => void redeemed.push(code),
		});
		expect(result).toEqual({ kind: "signed-in", user: "owner" });
		expect(redeemed).toEqual([]);
	});

	test("when not signed in, redeems the code and then reads the new session", async () => {
		let signedIn = false;
		const redeemed: string[] = [];
		const result = await resolveStartupSession("fresh-code", {
			getSession: async () => (signedIn ? { user: "owner" } : null),
			signIn: async ({ code }) => {
				redeemed.push(code);
				signedIn = true;
			},
		});
		expect(result).toEqual({ kind: "signed-in", user: "owner" });
		expect(redeemed).toEqual(["fresh-code"]);
	});

	test("when not signed in and the code is rejected, shows the sign-in error without a second session check", async () => {
		let sessionCalls = 0;
		const result = await resolveStartupSession("spent-code", {
			getSession: async () => {
				sessionCalls++;
				return null;
			},
			signIn: async () => {
				throw new Error("invalid or expired sign-in");
			},
		});
		expect(result).toEqual({ kind: "sign-in", notice: "The sign-in link was not accepted (invalid or expired sign-in). Ask for a new one." });
		expect(sessionCalls).toBe(1);
	});

	test("plain visit without a session opens the sign-in screen with no notice", async () => {
		const result = await resolveStartupSession("", {
			getSession: async () => null,
			signIn: async () => {
				throw new Error("should not run");
			},
		});
		expect(result).toEqual({ kind: "sign-in", notice: "" });
	});

	test("network failure reports that the service cannot be reached", async () => {
		const result = await resolveStartupSession("fresh-code", {
			getSession: async () => {
				throw new Error("connection refused");
			},
			signIn: async () => {
				throw new Error("should not run");
			},
		});
		expect(result).toEqual({ kind: "sign-in", notice: "Cannot reach the service: connection refused" });
	});
});

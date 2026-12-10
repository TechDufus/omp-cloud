/**
 * Initial session bootstrap for the dashboard page: checks whether the browser already holds a live session
 * cookie before redeeming a one-time `#<code>` link, so an already-signed-in window (for example a local Tern
 * window synced alongside a remote Tern client) never burns a code meant for another window.
 */

export interface StartupDeps {
	getSession(): Promise<{ user: string } | null>;
	signIn(credential: { code: string }): Promise<void>;
}

export type StartupResult = { kind: "signed-in"; user: string } | { kind: "sign-in"; notice: string };

/** Extracts a one-time sign-in code from `hash` (`#<code>`), or `""` for empty hashes and fragment routes (`#/…`). */
export function signInCodeFromHash(hash: string): string {
	const value = hash.startsWith("#") ? hash.slice(1) : hash;
	return value !== "" && !value.startsWith("/") ? value : "";
}

/** Resolves whether the page opens signed in or on the sign-in screen, redeeming `code` only when not already signed in. */
export async function resolveStartupSession(code: string, deps: StartupDeps): Promise<StartupResult> {
	try {
		const existing = await deps.getSession();
		if (existing !== null) return { kind: "signed-in", user: existing.user };
		if (code === "") return { kind: "sign-in", notice: "" };
		try {
			await deps.signIn({ code });
		} catch (error) {
			return { kind: "sign-in", notice: `The sign-in link was not accepted (${error instanceof Error ? error.message : String(error)}). Ask for a new one.` };
		}
		const current = await deps.getSession();
		return current === null ? { kind: "sign-in", notice: "" } : { kind: "signed-in", user: current.user };
	} catch (error) {
		return { kind: "sign-in", notice: `Cannot reach the service: ${error instanceof Error ? error.message : String(error)}` };
	}
}

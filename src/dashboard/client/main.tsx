/** The dashboard's entry: the frame guard, the sign-in flow, then the app. */
import { createRoot } from "react-dom/client";
import { getSession, getWhoami, onUnauthorized, signIn, signOut, type Whoami } from "./api";
import { App } from "./app/App";
import { clearQueryCache, messageOf } from "./app/query";
import { SessionProvider } from "./app/session";
import { resolveStartupSession, signInCodeFromHash } from "./app/startup";
import { pendingUpdateVersion } from "./app/update-context";
import { type Live, startLive } from "./live";
import { SignIn } from "./pages/SignIn";

/** The running signed-in session's event stream; `null` while signed out. */
let live: Live | null = null;

function stopSession(): void {
	live?.close();
	live = null;
	clearQueryCache();
}

/** Why the session ended: the restart of an update this browser asked for, else `otherwise`. */
function endedNotice(otherwise: string): string {
	const version = pendingUpdateVersion();
	return version === null ? otherwise : `omp-cloud restarted to update to ${version}, which ends dashboard sessions. Sign in again.`;
}

/** Inside a frame render nothing: the page must not be clickjacked. */
if (window.top === window.self) {
	const container = document.getElementById("app");
	if (!container) throw new Error("index.html has no #app element");
	const root = createRoot(container);

	const showSignIn = (notice: string): void => {
		stopSession();
		root.render(<SignIn notice={notice} onSignedIn={() => void start()} />);
	};

	const startSession = (user: string, identity: Whoami): void => {
		stopSession();
		const stream = startLive(() => showSignIn(endedNotice("The connection to the service was lost and your session ended.")));
		live = stream;
		const value = {
			user,
			identity,
			live: stream,
			async signOut() {
				await signOut();
				showSignIn("");
			},
		};
		root.render(
			<SessionProvider value={value}>
				<App />
			</SessionProvider>,
		);
	};

	/** Signs in from the one-time code in the URL fragment only when not already signed in, then shows the dashboard or sign-in form. */
	const start = async (): Promise<void> => {
		const code = signInCodeFromHash(window.location.hash);
		if (code !== "") {
			// Keep the code out of history and the address bar before anything else happens.
			window.history.replaceState(null, "", window.location.pathname + window.location.search);
		}
		const outcome = await resolveStartupSession(code, { getSession, signIn });
		if (outcome.kind === "sign-in") {
			showSignIn(outcome.notice);
			return;
		}
		try {
			startSession(outcome.user, await getWhoami());
		} catch (error) {
			showSignIn(`Cannot reach the service: ${messageOf(error)}`);
		}
	};
	onUnauthorized(() => showSignIn(endedNotice("Your session ended. Sign in again.")));
	void start();
}

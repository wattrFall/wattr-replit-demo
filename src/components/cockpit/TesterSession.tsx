/** What the invite-only copy adds around the app: a sample-data notice, and a prompt end when access is withdrawn. */
import { useEffect, useState, type ReactNode } from "react";
import { CONSOLE_PATH, SESSION_CHECK_PATH, SESSION_ENDED, sessionHasEnded, withSessionSignals } from "@/lib/testerMode";
import { navigate } from "./api";
import { StateScreen } from "./PublicScreens";

const CHECK_MS = 20_000;

export function TesterSession({ children }: { children: ReactNode }) {
  const [ended, setEnded] = useState(false);
  useEffect(() => {
    const end = () => setEnded(true);
    addEventListener(SESSION_ENDED, end);
    return () => removeEventListener(SESSION_ENDED, end);
  }, []);
  // A page already open would otherwise stay on screen after access is withdrawn.
  useEffect(() => {
    if (ended) return;
    const check = () => {
      if (document.visibilityState !== "visible") return;
      fetch(SESSION_CHECK_PATH, withSessionSignals({ cache: "no-store" }))
        .then((response) => { if (sessionHasEnded(response)) setEnded(true); })
        .catch(() => { /* Offline is not signed out. */ });
    };
    const timer = setInterval(check, CHECK_MS);
    document.addEventListener("visibilitychange", check);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", check); };
  }, [ended]);
  if (ended) return <StateScreen
    kind="signed-out"
    title="Your session has ended"
    body="Sign in again with the email address that was invited. If that no longer works, ask the person who invited you."
    actions={<button type="button" className="button primary" onClick={() => location.assign(CONSOLE_PATH)}>Sign in again</button>}
  />;
  return <>{children}</>;
}

export function SampleDataNotice() {
  return <p className="sample-notice" role="note">
    <b>Sample data only.</b> Don't enter real names or customer details: other testers can see what you add. Resets overnight. <button type="button" className="text-link" onClick={() => navigate("/how-it-works")}>How it works</button>
  </p>;
}

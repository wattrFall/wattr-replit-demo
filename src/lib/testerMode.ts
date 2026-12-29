/**
 * Set when the app is built for the hosted, invite-only copy. Cloudflare Access
 * signs people in before the app loads, so that build carries no sign-in of its
 * own, sends no usage events and offers no uploads. The server enforces all of
 * this whatever the browser does; see server/tester-mode.ts.
 */
// Optional because tests load this code in Node, where there is no build environment.
export const TESTER_MODE = import.meta.env?.VITE_TESTER_MODE === "true";

/** Answered at the edge, so checking it wakes neither the server nor the database. */
export const SESSION_CHECK_PATH = "/session-check";
export const SIGN_OUT_PATH = "/cdn-cgi/access/logout";
/** Logging in is an ordinary visit to a page behind the gate: Access signs the person in and brings them back to it. */
export const CONSOLE_PATH = "/portfolio";
export const SESSION_ENDED = "wattr:session-ended";

/** Access answers an ended session with 401 or a redirect to its sign-in page. */
export const sessionHasEnded = (response: Response) => response.type === "opaqueredirect" || response.status === 401;

/** Ask Access for a plain 401, and never follow its redirect to another site. */
export function withSessionSignals(init: RequestInit = {}): RequestInit {
  if (!TESTER_MODE) return init;
  const headers = new Headers(init.headers);
  headers.set("X-Requested-With", "XMLHttpRequest");
  return { ...init, headers, redirect: "manual" };
}

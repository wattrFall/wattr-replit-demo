/**
 * Everything a stranger can open without signing in. The gate (tester.ts), the
 * Worker (index.ts) and the build all read this one list, and each path is
 * exact: no wildcards, so nothing can become public by being put next to these.
 */
export const PUBLIC_PATHS = ["/", "/how-it-works", "/welcome/app.css", "/welcome/app.js", "/welcome/icon.png"] as const;

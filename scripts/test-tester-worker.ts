/** The Worker in front of the tester environment, run here with a stand-in for its container. */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { PUBLIC_PATHS } from "../deploy/cloudflare/src/public-paths";
import { buildWelcome } from "./build-tester-welcome";

registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: `data:text/javascript,${encodeURIComponent("export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }")}`, format: "module", shortCircuit: true }
    : next(specifier, context),
});
// The real front page, as it ships. The build itself fails if any of the app is in it.
const { files, modules } = await buildWelcome();
const { default: worker, Cockpit } = await import("../deploy/cloudflare/src/index") as any;

type Seen = { url: string; method: string; headers: Headers; body: string };
function environment(options: { readyAfter?: number; dies?: boolean } = {}) {
  const seen: Seen[] = [];
  const starts: any[] = [];
  const timeouts: number[] = [];
  let probes = 0;
  let stops = 0;
  const stored = new Map<string, unknown>();
  const container = {
    running: false,
    start(config: unknown) { assert.equal(this.running, false, "never started twice"); this.running = true; probes = 0; starts.push(config); },
    async destroy() { this.running = false; stops += 1; },
    async setInactivityTimeout(ms: number) { timeouts.push(ms); },
    getTcpPort: (port: number) => ({
      fetch: async (input: Request | string, init?: RequestInit) => {
        assert.equal(port, 8080);
        const request = new Request(input, init);
        if (options.dies) { container.running = false; throw new Error("connection refused"); }
        if (request.url.endsWith("/api/health") && (probes += 1) <= (options.readyAfter ?? 0)) throw new Error("not listening");
        if (request.url.endsWith("/api/health")) return new Response(null, { status: 401 });
        seen.push({ url: request.url, method: request.method, headers: request.headers, body: await request.text() });
        return Response.json({ from: "server" });
      },
    }),
  };
  const env: any = {
    ACCESS_TEAM_DOMAIN: "https://t.cloudflareaccess.com", ACCESS_AUD: "a", PUBLIC_APP_URL: "https://staging.example",
    DATABASE_URL: "postgres://x", SESSION_SECRET: "s", MESSAGE_ENCRYPTION_KEY: "m", RESET_SECRET: "the-reset-secret",
  };
  const context = {
    container, blockConcurrencyWhile: (work: () => unknown) => work(),
    storage: { get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => { stored.set(key, value); } },
  };
  const cockpit = new Cockpit(context, env);
  env.COCKPIT = { getByName: () => cockpit };
  const go = (path: string, init: RequestInit = {}, signedIn = true) => worker.fetch(new Request(`https://staging.example${path}`, {
    ...init, headers: { ...(signedIn ? { "Cf-Access-Jwt-Assertion": "signed-token" } : {}), ...(init.headers as Record<string, string> ?? {}) },
  }), env);
  return { env, container, context, seen, starts, timeouts, go, stops: () => stops };
}

// Without a token from the gate, nothing is served and the server is not even woken.
const closed = environment();
for (const path of ["/portfolio", "/api/me", "/session-check", "/internal/reset", "/assets/index.js", "/wattr-icon.png"]) assert.equal((await closed.go(path, {}, false)).status, 403, path);
assert.equal(closed.starts.length, 0);

// The front page is the whole of what a stranger can open. It comes from the
// Worker's own files, the same with or without a token, and wakes nothing.
closed.env.COCKPIT = { getByName: () => { throw new Error("a public request reached for the container"); } };
const [html, , css, js, icon] = files;
assert.deepEqual(files.map((file) => file.path), [...PUBLIC_PATHS]);
for (const file of files) {
  for (const signedIn of [false, true]) {
    const answer = await closed.go(file.path, {}, signedIn);
    assert.equal(answer.status, 200, file.path);
    assert.equal(answer.headers.get("content-type"), file.type);
    assert.equal(answer.headers.get("set-cookie"), null);
    assert.match(answer.headers.get("content-security-policy"), /default-src 'none'/);
    assert.match(answer.headers.get("x-robots-tag"), /noindex/);
    assert.deepEqual(Buffer.from(await answer.arrayBuffer()), Buffer.from(file.body, file.base64 ? "base64" : "utf8"), file.path);
  }
  const head = await closed.go(file.path, { method: "HEAD" }, false);
  assert.deepEqual([head.status, await head.text()], [200, ""]);
  assert.equal((await closed.go(file.path, { headers: { "If-None-Match": `"${file.etag}"` } }, false)).status, 304);
  assert.match((await closed.go(`${file.path}?v=${file.etag}`, {}, false)).headers.get("cache-control"), /immutable/);
  assert.match((await closed.go(`${file.path}?v=old`, {}, false)).headers.get("cache-control"), /must-revalidate/, "an old version is never kept as the new one");
  // Access opens a path for every method, so a made-up token could come with these.
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) for (const signedIn of [false, true]) assert.equal((await closed.go(file.path, { method }, signedIn)).status, 405, `${method} ${file.path}`);
}
for (const [, address] of html.body.matchAll(/(?:src|href)="([^"?]+)/g)) assert.ok((PUBLIC_PATHS as readonly string[]).includes(address), `the page loads ${address}`);
assert.ok(!/\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon|\bimport\(/.test(js.body), "the page can call nothing");
assert.deepEqual([...new Set(js.body.match(/["'`]\/[a-z][^"'`\s]*["'`]/g))].map((path) => path.slice(1, -1)).sort(), ["/how-it-works", "/portfolio"], "the only addresses it knows");
assert.ok(js.body.includes("Log in") && !js.body.includes("Sign in to the demo"));
assert.deepEqual(modules.filter((id) => !id.includes("node_modules") && !id.startsWith("\0")).filter((id) => ![
  "src/welcome/main.tsx", "src/index.css", "src/lib/testerMode.ts", "src/lib/tickets/tickets.ts", "src/components/tickets/StatusMark.tsx",
  "src/components/cockpit/PublicScreens.tsx", "src/components/cockpit/ChatStory.tsx", "src/components/cockpit/ui.tsx", "src/components/cockpit/api.ts",
].includes(id)), [], "nothing else from the app is built in");
assert.deepEqual(css.body.match(/cockpit-nav|handover|facility|sbx-|assistant|composer|twin/g), null, "the app's styles stay behind");
assert.ok(icon.base64);

// Another spelling of a public path is refused before any token is looked at, in
// case Access takes it for the real one and lets a made-up token through.
for (const path of [
  "//", "/%2f", "/%252f", "/;x", "//how-it-works", "/how-it-works/", "/HOW-IT-WORKS", "/how%2dit%2dworks", "/how-it-works;x", "/how-it-works%20", "/x%2f..%2fhow-it-works", "/how-it-works%5c",
  "/welcome", "/welcome/", "/Welcome/app.js", "/welcome/files.json", "/welcome/app.js/", "/welcome/app.js.map", "/welcome%2fapp.js", "/welcome/app.js%2fx", "/welcome//app.js", "/%77elcome/app.js", "/%2577elcome/app.js",
]) for (const signedIn of [false, true]) assert.equal((await closed.go(path, {}, signedIn)).status, 404, path);
// One that climbs out of a public path is an ordinary closed path.
for (const path of ["/welcome/../api/me", "/welcome/%2e%2e/api/me", "/how-it-works/../api/me", "/welcome/..%2fapi%2fme", "/welcome/app.js/../../api/me", "//api/me", "/%2fapi/me", "/how-it-works/api/me", "/index.html"]) {
  assert.equal((await closed.go(path, {}, false)).status, 403, path);
}
assert.equal(closed.starts.length, 0);

// The session check never wakes the server, and the reset is not reachable from outside.
assert.equal((await closed.go("/session-check")).status, 204);
for (const path of ["/internal/reset", "/INTERNAL/reset", "/internal"]) {
  assert.equal((await closed.go(path, { method: "POST", headers: { "x-wattr-reset-secret": "the-reset-secret" } })).status, 404, path);
}
assert.equal(closed.starts.length, 0);

// Requests arriving together while it is asleep share one start.
const open = environment({ readyAfter: 2 });
const answers = await Promise.all([open.go("/a?b=1"), open.go("/api/x", { method: "POST", body: "hello", headers: { "x-wattr-reset-secret": "guess" } }), open.go("/c")]);
assert.deepEqual(answers.map((answer) => answer.status), [200, 200, 200]);
assert.equal(open.starts.length, 1);
assert.deepEqual(open.timeouts, [600_000]);
const posted = open.seen.find((item) => item.method === "POST")!;
assert.equal(posted.body, "hello");
assert.equal(posted.headers.get("cf-access-jwt-assertion"), "signed-token");
assert.equal(posted.headers.get("x-wattr-reset-secret"), null, "visitors cannot pass a reset secret along");
assert.ok(open.seen.some((item) => item.url === "http://container/a?b=1"));
assert.equal(open.starts[0].env.WATTR_TESTER_MODE, "true");
assert.equal(open.starts[0].enableInternet, true);

// It wakes again after sleeping.
open.container.running = false;
assert.equal((await open.go("/again")).status, 200);
assert.equal(open.starts.length, 2);

// After a deploy it is kept if nothing changed, and replaced if its settings did.
const redeploy = async (change: Record<string, string>) => {
  const env = { ...open.env, ...change };
  const next = new Cockpit(open.context, env);
  env.COCKPIT = { getByName: () => next };
  return (await worker.fetch(new Request("https://staging.example/portfolio", { headers: { "Cf-Access-Jwt-Assertion": "signed-token" } }), env)).status;
};
assert.equal(await redeploy({}), 200);
assert.deepEqual([open.starts.length, open.stops()], [2, 0]);
assert.equal(await redeploy({ PUBLIC_APP_URL: "https://app.example" }), 200);
assert.deepEqual([open.starts.length, open.stops()], [3, 1]);
assert.equal(open.starts[2].env.PUBLIC_APP_URL, "https://app.example");

// The nightly job reaches the reset with the secret.
await worker.scheduled({}, open.env);
const reset = open.seen.at(-1)!;
assert.deepEqual([reset.method, reset.url, reset.headers.get("x-wattr-reset-secret")], ["POST", "http://container/internal/reset", "the-reset-secret"]);

// A server that cannot start gives a page that retries, and JSON to the app.
const quiet = console.error;
console.error = () => {};
const broken = environment({ dies: true });
const page = await broken.go("/portfolio", { headers: { Accept: "text/html" } });
assert.equal(page.status, 503);
assert.match(await page.text(), /Waking the sample environment/);
assert.equal((await broken.go("/api/me")).status, 503);
assert.equal(broken.starts.length, 2, "a failed start is tried again");
console.error = quiet;
// Every request and the nightly job go to one object placed beside the database, and
// the container left at the old place is stopped once, before the new one starts.
{
  const events: string[] = [];
  const objects = new Map<string, any>();
  const hints = new Map<string, unknown>();
  const env: any = { ...open.env };
  let running = "cockpit"; // as a deploy finds it: the former object's container is awake
  env.COCKPIT = { getByName: (name: string, options?: { locationHint?: string }) => {
    if (options) hints.set(name, options.locationHint);
    if (!objects.has(name)) {
      const stored = new Map<string, unknown>();
      const container = {
        get running() { return running === name; },
        start() { assert.equal(running, "", "only one container at a time"); running = name; events.push(`start ${name}`); },
        async destroy() { running = ""; events.push(`stop ${name}`); },
        async setInactivityTimeout() {},
        getTcpPort: () => ({ fetch: async () => Response.json({ from: name }) }),
      };
      objects.set(name, new Cockpit({
        container, blockConcurrencyWhile: (work: () => unknown) => work(),
        storage: { get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => { stored.set(key, value); } },
      }, env));
    }
    return objects.get(name);
  } };
  const visit = async () => (await worker.fetch(new Request("https://staging.example/api/me", { headers: { "Cf-Access-Jwt-Assertion": "signed-token" } }), env)).json();
  const home = "cockpit-apac-se";
  assert.deepEqual(await visit(), { from: home });
  await worker.scheduled({}, env);
  assert.deepEqual(events, ["stop cockpit", `start ${home}`]);
  assert.deepEqual([...hints], [[home, "apac-se"]]);
  running = ""; // asleep; waking does not disturb the old place again
  objects.get("cockpit").retire = () => { throw new Error("already moved"); };
  await visit();
  assert.deepEqual(events.slice(2), [`start ${home}`]);
}

console.log("Tester Worker checks passed.");

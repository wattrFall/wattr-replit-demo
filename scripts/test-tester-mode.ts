/**
 * Tester mode, end to end: the real production server behind a stand-in for
 * Cloudflare Access's signing keys, on its own throwaway database.
 *
 *   npm run test:tester-mode            the server from source
 *   npm run test:tester-mode -- --image the bundled file that ships in the container
 *   npm run test:tester-mode -- --container <image>   the built container itself, through Docker
 *
 * It never touches the database DATABASE_URL names; it only creates and drops
 * separate ones on the same server.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHmac, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { createPool, IDLE_CONNECTION_MS } from "../server/database-pool";
import { createAccessVerifier, identityFromClaims, testerConfig } from "../server/tester-mode";
import { availableTestPort } from "./test-port";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const useImage = process.argv.includes("--image");
const containerImage = process.argv.includes("--container") ? process.argv[process.argv.indexOf("--container") + 1] : undefined;

const issuer = "https://wattr-test.cloudflareaccess.com";
const audience = randomBytes(32).toString("hex");
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwks = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "key-1", alg: "RS256", use: "sig" }] };

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const seconds = () => Math.floor(Date.now() / 1000);
function token(claims: Record<string, unknown> = {}, options: { key?: KeyObject; header?: Record<string, unknown> } = {}) {
  const body = `${part({ alg: "RS256", kid: "key-1", ...options.header })}.${part({
    iss: issuer, aud: [audience], sub: randomUUID(), email: "jane.tan@example.com", iat: seconds(), nbf: seconds(), exp: seconds() + 600, ...claims,
  })}`;
  return `${body}.${sign("RSA-SHA256", Buffer.from(body), options.key ?? privateKey).toString("base64url")}`;
}
const publicPem = publicKey.export({ format: "pem", type: "spki" }) as string;
const unsigned = `${part({ alg: "none", kid: "key-1" })}.${part({ iss: issuer, aud: [audience], sub: "x", email: "jane.tan@example.com", exp: seconds() + 600 })}.`;
const confusedBody = `${part({ alg: "HS256", kid: "key-1" })}.${part({ iss: issuer, aud: [audience], sub: "x", email: "jane.tan@example.com", exp: seconds() + 600 })}`;

const BAD_TOKENS: Record<string, string | undefined> = {
  missing: undefined,
  garbage: "not-a-token",
  "signed by someone else": token({}, { key: stranger.privateKey }),
  "unknown key": token({}, { header: { kid: "key-2" } }),
  unsigned,
  "public key used as a shared secret": `${confusedBody}.${createHmac("sha256", publicPem).update(confusedBody).digest("base64url")}`,
  expired: token({ exp: seconds() - 5 }),
  "not valid yet": token({ nbf: seconds() + 600 }),
  "another application": token({ aud: [randomBytes(32).toString("hex")] }),
  "another team": token({ iss: "https://someone-else.cloudflareaccess.com" }),
  "a service, not a person": token({ email: undefined, common_name: "service" }),
  "altered after signing": (() => { const [head, , tail] = token().split("."); return `${head}.${part({ iss: issuer, aud: [audience], sub: "x", email: "boss@example.com", exp: seconds() + 600 })}.${tail}`; })(),
};

const goodEnv = {
  WATTR_TESTER_MODE: "true", NODE_ENV: "production", ACCESS_TEAM_DOMAIN: issuer, ACCESS_AUD: audience,
  RESET_SECRET: randomBytes(32).toString("hex"), SESSION_SECRET: randomBytes(32).toString("hex"),
  MESSAGE_ENCRYPTION_KEY: randomBytes(32).toString("base64"), DATABASE_URL: "postgres://user:pass@db.example/wattr",
};

async function checkTokens() {
  let fetches = 0;
  let clock = Date.now();
  const verifyToken = createAccessVerifier({ issuer, audience }, { fetchKeys: async () => { fetches += 1; return jwks; }, now: () => clock });
  assert.equal((await verifyToken(token({ email: "Jane.Tan@Example.com" })))?.email, "jane.tan@example.com");
  for (const [name, value] of Object.entries(BAD_TOKENS)) assert.equal(await verifyToken(value), undefined, `a token that is ${name} must be refused`);
  for (let index = 0; index < 50; index += 1) await verifyToken(token({}, { header: { kid: `made-up-${index}` } }));
  assert.equal(fetches, 1, "made-up key names must not make the server call Cloudflare each time");
  clock += 31_000;
  await verifyToken(token({}, { header: { kid: "rotated" } }));
  assert.equal(fetches, 2, "a new signing key is picked up");
  const offline = createAccessVerifier({ issuer, audience }, { fetchKeys: async () => { throw new Error("offline"); } });
  const quiet = console.error;
  console.error = () => {};
  assert.equal(await offline(token()), undefined, "without the signing keys nobody gets in");
  console.error = quiet;

  const person = identityFromClaims({ email: "jane.tan+wattr@example.com" });
  assert.equal(person.displayName, "Jane Tan");
  assert.doesNotMatch(person.userId, /jane|example/);
}

function checkConfiguration() {
  assert.equal(testerConfig({}), undefined);
  assert.equal(testerConfig({ WATTR_TESTER_MODE: "false" }), undefined);
  assert.ok(testerConfig(goodEnv));
  const refused: Array<Record<string, string | undefined>> = [
    { NODE_ENV: "test" }, { NODE_ENV: "development" }, { NODE_ENV: undefined }, { WATTR_TESTER_MODE: "TRUE" },
    { ACCESS_TEAM_DOMAIN: undefined }, { ACCESS_TEAM_DOMAIN: "https://evil.example" }, { ACCESS_TEAM_DOMAIN: "http://wattr.cloudflareaccess.com" },
    { ACCESS_AUD: undefined }, { RESET_SECRET: "short" }, { SESSION_SECRET: undefined }, { MESSAGE_ENCRYPTION_KEY: undefined },
    { DATABASE_URL: undefined }, { DATABASE_URL: "postgres://u:p@ep-x-pooler.region.example/db" },
    { CLERK_SECRET_KEY: "x" }, { WATTR_OWNER_USER_ID: "x" }, { SLACK_SIGNING_SECRET: "x" }, { TEAMS_OUTGOING_WEBHOOK_SECRET: "x" }, { ASK_WATTR_MODEL_URL: "x" },
  ];
  for (const change of refused) assert.throws(() => testerConfig({ ...goodEnv, ...change }), /will not start/, `must refuse ${JSON.stringify(change)}`);
}

const work = mkdtempSync(join(tmpdir(), "wattr-tester-"));
const stub = join(work, "access-keys.mjs");
// Only the test process swaps the key address; the server has no setting for it.
writeFileSync(stub, `const real = globalThis.fetch;
globalThis.fetch = (url, init) => String(url) === ${JSON.stringify(`${issuer}/cdn-cgi/access/certs`)}
  ? Promise.resolve(Response.json(${JSON.stringify(jwks)}))
  : (console.error("UNEXPECTED OUTSIDE CALL", String(url)), real(url, init));
`);

const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const databases: string[] = [];
async function createDatabase() {
  const name = `wattr_tester_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  databases.push(name);
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${name}`;
  return url.toString();
}

const running = new Set<ChildProcess>();
async function startServer(databaseUrl: string) {
  const port = await availableTestPort();
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, ...goodEnv, DATABASE_URL: databaseUrl, PORT: String(port),
    PUBLIC_APP_URL: "https://staging.example.test", NODE_OPTIONS: `--import=${stub}`,
  };
  const inside = new URL(databaseUrl);
  inside.hostname = "host.docker.internal";
  // Settings go in by name, so secrets stay out of the process list.
  const settings = { ...goodEnv, DATABASE_URL: inside.toString(), PUBLIC_APP_URL: env.PUBLIC_APP_URL, NODE_OPTIONS: "--import=/keys/access-keys.mjs" };
  const child = containerImage
    ? spawn("docker", ["run", "--rm", "--init=false", "--platform", "linux/amd64", "--memory", "1g", "--cpus", "0.25", "-p", `127.0.0.1:${port}:8080`,
      "-v", `${work}:/keys:ro`, ...Object.keys(settings).flatMap((name) => ["-e", name]), containerImage], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...settings } as NodeJS.ProcessEnv })
    : useImage
    ? spawn(process.execPath, ["server/index.mjs"], { cwd: "deploy/cloudflare/image", env })
    : spawn(process.execPath, ["--import", "tsx", "server/index.ts"], { env });
  running.add(child);
  let log = "";
  child.stdout!.on("data", (chunk) => { log += chunk; });
  child.stderr!.on("data", (chunk) => { log += chunk; });
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => { running.delete(child); resolve(code); }));
  const base = `http://127.0.0.1:${port}`;
  const started = performance.now();
  for (;;) {
    if (child.exitCode !== null) break;
    if (performance.now() - started > 40_000) throw new Error(`The server did not start:\n${log}`);
    if (await fetch(`${base}/api/health`).then(() => true, () => false)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { base, child, exited, log: () => log, startMs: Math.round(performance.now() - started) };
}

async function checkServer() {
  const url = await createDatabase();
  const db = new pg.Pool({ connectionString: url, max: 2 });
  db.on("error", () => {});
  const server = await startServer(url);
  assert.equal(server.child.exitCode, null, server.log());
  const call = async (jwt: string | undefined, path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${server.base}${path}`, {
      method, redirect: "manual",
      headers: { ...(jwt ? { "Cf-Access-Jwt-Assertion": jwt } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, json, text, headers: response.headers };
  };
  const count = async (table: string) => Number((await db.query(`SELECT count(*) FROM ${table}`)).rows[0].count);
  const jane = token({ email: "jane.tan@example.com", sub: "jane" });
  const preparations = (log: string) => log.split("canonical seed are ready").length - 1;
  const omar = token({ email: "omar@example.com", sub: "omar" });

  // Nothing at all without a good token: not a page, a file, the health check or a webhook.
  const paths = ["/", "/portfolio", "/logo.svg", "/guest/invite/abc", "/api/health", "/api/me", "/api/nothing", "/session-check", "/api/__clerk/v1/client", "/internal/reset"];
  await Promise.all(Object.entries(BAD_TOKENS).flatMap(([name, value]) => paths.map(async (path) => {
    const answer = await call(value, path, "GET", undefined, { "x-test-user-id": "anyone", "Cf-Access-Authenticated-User-Email": "jane.tan@example.com", Cookie: `CF_Authorization=${jane}` });
    assert.equal(answer.status, 401, `${path} with a token that is ${name}`);
    assert.doesNotMatch(answer.text, /<html|<script/i);
  })));
  for (const path of ["/api/integrations/slack/commands", "/api/integrations/teams/messages"]) assert.equal((await call(undefined, path, "POST", {})).status, 401);
  assert.equal(await count("users WHERE id LIKE 'tester-%' OR id = 'anyone'"), 0, "a refused request leaves nothing behind");

  // An invited person gets an ordinary seat under their own name, whatever headers they add.
  const page = await call(jane, "/facilities/sfo-01/tickets");
  assert.equal(page.status, 200);
  assert.match(page.text, /<div id="root">/);
  assert.match(page.headers.get("x-robots-tag") ?? "", /noindex/);
  assert.equal((await call(jane, "/session-check")).status, 204);
  const me = (await call(jane, "/api/me", "GET", undefined, { "x-test-user-id": "wattr-owner" })).json;
  assert.equal(me.display_name, "Jane Tan");
  assert.equal(me.role, "OPERATOR");
  assert.equal(me.is_admin, false);
  assert.equal(me.theme, "dark", "a new tester starts in dark, like every new account");
  assert.equal(me.is_owner ?? false, false);
  assert.equal(await count("users WHERE email IS NOT NULL AND email LIKE '%example.com'"), 0, "tester emails are not stored");

  // Every demo role is available, and none of them leads to administrator or owner.
  for (const role of ["PORTFOLIO_MANAGER", "ENGINEER", "VIEWER", "MODEL_ADMIN", "OPERATOR"]) {
    assert.equal((await call(jane, "/api/me/role", "POST", { role })).status, 200, role);
    const seat = (await call(jane, "/api/me")).json;
    assert.equal(seat.role, role);
    assert.equal(seat.is_admin, false, `${role} must not be an administrator`);
    assert.equal((await call(jane, "/api/admin/memberships")).status, 403, role);
    if (role === "PORTFOLIO_MANAGER") assert.equal((await call(jane, "/api/learning/outcomes")).status, 403);
  }
  assert.equal(await count("organizations WHERE owner_user_id LIKE 'tester-%'"), 0, "no tester becomes the owner");
  assert.equal(await count("memberships WHERE is_admin"), 0);

  // No analytics, no uploads, no outside services.
  const facility = "/api/facilities/sfo-01";
  await call(jane, "/api/me/role", "POST", { role: "ENGINEER" });
  const blocked: Array<[string, string, unknown]> = [
    ["POST", "/api/learning/events", { eventName: "FACILITY_DRILLDOWN", facilityId: "sfo-01", sessionId: randomUUID() }],
    ["POST", "/api/learning/errors", { category: "APPLICATION_FAULT", code: "HTTP_500", surface: "PORTFOLIO" }],
    ["POST", "/api/learning/feedback", { surface: "PORTFOLIO", sentiment: "POSITIVE", feedbackCode: "HELPFUL" }],
    ["POST", "/API/Learning/feedback", { surface: "PORTFOLIO", sentiment: "POSITIVE", feedbackCode: "HELPFUL" }],
    ["POST", "/api/learning/operator-sessions", { facilityId: "sfo-01" }],
    ["POST", `${facility}/imports/floorplans`, { name: "plan.png", mimeType: "image/png", contentBase64: "iVBORw0KGgo=" }],
    ["POST", `${facility}/imports/ifc`, { name: "a.ifc", mimeType: "application/x-step", contentBase64: "SVNP" }],
    ["POST", `${facility}/IMPORTS/ifc/`, { name: "a.ifc", mimeType: "application/x-step", contentBase64: "SVNP" }],
    ["POST", `${facility}/replay/datasets`, { sourceName: "real.csv", csv: "timestamp,rack_id" }],
    ["POST", `${facility}/replay/datasets/`, { source: ["SYNTHETIC_DEMO"], sourceName: "real.csv", csv: "timestamp,rack_id" }],
    ["GET", "/api/integrations/chat/status", undefined],
    ["POST", "/api/integrations/chat/link-codes", {}],
  ];
  for (const [method, path, body] of blocked) {
    const answer = await call(jane, path, method, body);
    assert.equal(answer.status, 403, `${method} ${path} answered ${answer.status}`);
    assert.match(answer.json.error, /turned off/);
  }
  assert.equal((await call(jane, `${facility}/replay/datasets`, "POST", { source: "SYNTHETIC_DEMO" })).status, 201, "the built-in sample dataset still works");
  await call(jane, "/api/facilities/not-mine/operations");
  await call(jane, `${facility}/history`);
  for (const table of ["product_learning_events", "product_learning_errors", "product_feedback", "operator_test_sessions", "facility_import_files", "chat_link_codes"]) {
    assert.equal(await count(table), 0, `${table} must stay empty`);
  }

  // A tester whose first page is a messages or tickets link is let in too.
  const first = await call(omar, "/api/tickets/facilities/sfo-01");
  assert.equal(first.status, 200, first.text);
  assert.ok(first.json.tickets.length > 0, "sample tickets are there");

  // The reset clears what testers did, and answers only to its secret.
  const made = await call(jane, "/api/tickets/facilities/sfo-01", "POST", { type: "REMOTE_HANDS", title: "Tester ticket to clear", description: "Sample" });
  assert.equal(made.status, 201, made.text);
  await db.query("INSERT INTO users (id, display_name) VALUES ('leftover', 'Leftover')");
  for (const headers of [{}, { "x-wattr-reset-secret": "wrong" }, { "x-wattr-reset-secret": "" }]) {
    assert.equal((await call(jane, "/internal/reset", "POST", undefined, headers as Record<string, string>)).status, 404);
  }
  assert.equal(await count("users WHERE id = 'leftover'"), 1);
  const [reset, during] = await Promise.all([
    call(undefined, "/internal/reset", "POST", undefined, { "x-wattr-reset-secret": goodEnv.RESET_SECRET }),
    new Promise((resolve) => setTimeout(resolve, 60)).then(() => call(jane, "/api/me")),
  ]);
  assert.equal(reset.status, 200, server.log());
  assert.ok([200, 503].includes(during.status), `a request during the reset answered ${during.status}`);
  assert.equal(await count("users WHERE id = 'leftover'"), 0);
  assert.equal(await count("tickets WHERE title = 'Tester ticket to clear'"), 0);
  const again = await call(jane, "/api/me");
  assert.equal(again.status, 200);
  assert.equal(again.json.role, "OPERATOR", "roles go back to the start as well");
  assert.equal((await call(jane, "/api/tickets/facilities/sfo-01")).json.tickets.length, first.json.tickets.length);
  assert.doesNotMatch(server.log(), /UNEXPECTED OUTSIDE CALL/, "the server talks to nothing but Access and its database");
  assert.doesNotMatch(server.log(), /jane\.tan@|omar@/, "emails stay out of the logs");

  await checkSpeedAndAccess(call, db, jane);

  // Waking from sleep keeps the day's work.
  await call(jane, "/api/me/role", "POST", { role: "VIEWER" });
  server.child.kill();
  await server.exited;
  const woken = await startServer(url);
  const back = await fetch(`${woken.base}/api/me`, { headers: { "Cf-Access-Jwt-Assertion": jane } }).then((response) => response.json());
  assert.equal(back.role, "VIEWER");
  woken.child.kill();
  await woken.exited;

  // A finished image knows the database it prepared; another build, or an erased database, is prepared again.
  if (useImage || containerImage) {
    assert.equal(preparations(server.log()), 2, "prepared at the start and after the reset");
    assert.equal(preparations(woken.log()), 0, "waking does not repeat the setup");
    await db.query("UPDATE sandbox_prepared SET build = 'an older build'");
    const updated = await startServer(url);
    assert.equal(preparations(updated.log()), 1, "a new build prepares the database");
    updated.child.kill();
    await updated.exited;
    await db.query("DROP SCHEMA public CASCADE");
    await db.query("CREATE SCHEMA public");
    const rebuilt = await startServer(url);
    assert.equal(preparations(rebuilt.log()), 1, "an erased database is prepared");
    rebuilt.child.kill();
    await rebuilt.exited;
    assert.ok(await count("tickets") > 0);
  }
  await db.end();
  return { firstStartMs: server.startMs, wakeMs: woken.startMs };
}

type Call = (jwt: string | undefined, path: string, method?: string, body?: unknown) => Promise<{ status: number; json: any; headers: Headers }>;

/**
 * Speed as a number of round trips to the database that wait for one another,
 * which is what distance multiplies and what a clock on this machine cannot
 * show. And proof that fewer of them still means the access check is made anew
 * on every request.
 */
async function checkSpeedAndAccess(call: Call, db: pg.Pool, jwt: string) {
  const list = "/api/tickets/facilities/sfo-01";
  const conversations = "/api/messages/facilities/sfo-01/conversations";
  assert.equal((await call(jwt, "/api/me/role", "POST", { role: "OPERATOR" })).status, 200);
  const ticket = `/api/tickets/${(await call(jwt, list)).json.tickets[0].id}`;
  const thread = `/api/messages/conversations/${(await call(jwt, conversations)).json.find((item: any) => item.kind === "RECORD").id}`;

  const most: Array<[number, string, string, unknown?]> = [
    [2, "GET", "/api/me"], [2, "GET", "/api/facilities"], [2, "GET", list], [3, "GET", ticket],
    [2, "GET", conversations], [2, "GET", "/api/messages/facilities/sfo-01/people"], [4, "GET", thread],
    [4, "POST", `${thread}/messages`, { body: "Sample message" }], [3, "GET", "/api/facilities/sfo-01/handover"],
  ];
  for (const [limit, method, path, body] of most) {
    const answer = await call(jwt, path, method, body);
    const timing = answer.headers.get("server-timing") ?? "";
    assert.ok(answer.status < 300, `${method} ${path} answered ${answer.status}`);
    // Numbers only, whatever was asked for.
    const trips = timing.match(/^total;dur=[\d.]+, db;dur=[\d.]+;desc="(\d+) trips, \d+ queries"$/)?.[1];
    assert.ok(trips, `${path} reports its timing: ${timing}`);
    assert.ok(Number(trips) >= 1 && Number(trips) <= limit, `${method} ${path} waits for ${trips} round trips, and should need ${limit} at most`);
  }
  // A count would tell apart what does not exist and what may not be seen.
  for (const path of [`/api/tickets/${randomUUID()}`, "/api/tickets/facilities/nowhere", "/api/nothing"]) {
    const refused = await call(jwt, path);
    assert.deepEqual([refused.status, refused.headers.get("server-timing")], [404, null], path);
  }

  // Taking a permission away counts from the very next request, on connections that are already open.
  const everything = [list, ticket, conversations, thread, "/api/facilities/sfo-01/handover"];
  const statuses = async () => Promise.all(everything.map(async (path) => (await call(jwt, path)).status));
  const { rows: [{ user_id: userId }] } = await db.query("SELECT user_id FROM memberships WHERE user_id LIKE 'tester-%' AND user_id = (SELECT id FROM users WHERE display_name = 'Jane Tan')");
  assert.deepEqual(await statuses(), everything.map(() => 200));
  await db.query("UPDATE facility_permissions SET can_view = false WHERE user_id = $1", [userId]);
  assert.deepEqual(await statuses(), everything.map(() => 404), "a removed view permission closes every route at once");
  assert.equal((await call(jwt, `${thread}/messages`, "POST", { body: "Too late" })).status, 404);
  await db.query("UPDATE facility_permissions SET can_view = true, can_operate = false WHERE user_id = $1", [userId]);
  assert.deepEqual(await statuses(), everything.map(() => 200));
  for (const path of [list, "/api/facilities/sfo-01/handover"]) assert.equal((await call(jwt, path)).json.canWrite, false, path);
  assert.equal((await call(jwt, ticket)).json.you.canWrite, false);
  const you = (await call(jwt, thread)).json.you;
  assert.deepEqual([you.canManage, you.canCreateTickets], [false, false]);
  assert.equal((await call(jwt, `${ticket}/notes`, "POST", { note: "No seat for this" })).status, 403);
  await db.query("UPDATE facility_permissions SET can_operate = true WHERE user_id = $1", [userId]);
  assert.equal((await call(jwt, list)).json.canWrite, true);
  // An engineer writes through their role, without the operate permission.
  await db.query("UPDATE memberships SET role = 'ENGINEER' WHERE user_id = $1", [userId]);
  assert.equal((await call(jwt, list)).json.canWrite, true);
  await db.query("UPDATE memberships SET role = 'VIEWER' WHERE user_id = $1", [userId]);
  assert.equal((await call(jwt, list)).json.canWrite, false);
}

/** Connections outlast the gap between two refreshes, and losing one never stops the server. */
async function checkConnections() {
  const longestRefresh = 15_000; // LIST_POLL_MS in TicketsPage.tsx
  const databaseSleeps = 5 * 60_000;
  assert.ok(IDLE_CONNECTION_MS >= 2 * longestRefresh && IDLE_CONNECTION_MS < databaseSleeps);
  const pool = createPool(process.env.DATABASE_URL);
  assert.equal(pool.options.idleTimeoutMillis, IDLE_CONNECTION_MS);
  const client = await pool.connect();
  await client.query("BEGIN");
  const { rows: [{ pid }] } = await client.query("SELECT pg_backend_pid() AS pid");
  const lost = new Promise((resolve) => client.once("end", resolve));
  await admin.query("SELECT pg_terminate_backend($1)", [pid]);
  await lost; // an unhandled error here would have ended this process
  await assert.rejects(client.query("SELECT 1"));
  client.release(true);
  assert.equal((await pool.query("SELECT 1 AS ok")).rows[0].ok, 1, "the pool opens a new connection");
  await pool.end();
}

/** Tester mode pointed at a database already in use must stop, and leave it exactly as it was. */
async function checkOtherDatabaseIsSafe() {
  const url = await createDatabase();
  const db = new pg.Pool({ connectionString: url, max: 1 });
  await db.query("CREATE TABLE precious (note text)");
  await db.query("INSERT INTO precious VALUES ('keep me')");
  const server = await startServer(url);
  assert.notEqual(await server.exited, 0);
  assert.match(server.log(), /nothing was changed/);
  assert.equal((await db.query("SELECT note FROM precious")).rows[0].note, "keep me");
  assert.equal((await db.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'")).rows[0].n, 1);
  await db.end();
}

if (useImage && !existsSync("deploy/cloudflare/image/server/index.mjs")) {
  const built = spawnSync("npm", ["run", "build:tester"], { stdio: "inherit" });
  if (built.status !== 0) throw new Error("The tester image files did not build");
}

try {
  checkConfiguration();
  const [, timing] = await Promise.all([checkTokens(), checkServer(), checkOtherDatabaseIsSafe(), checkConnections()]);
  console.log(`Tester mode checks passed (${containerImage ? "container" : useImage ? "bundled image files" : "source"}). First start ${timing.firstStartMs} ms, wake-up ${timing.wakeMs} ms.`);
} finally {
  for (const child of running) child.kill("SIGKILL");
  for (const name of databases) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.end();
  rmSync(work, { recursive: true, force: true });
}

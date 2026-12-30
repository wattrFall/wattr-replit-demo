/** The setup and invite script, run against a stand-in for Cloudflare's command line. Nothing here reaches the network. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PUBLIC_PATHS } from "../deploy/cloudflare/src/public-paths";
import { databaseAddress } from "../deploy/cloudflare/tester";
import { buildWelcome } from "./build-tester-welcome";
import { ruleMatches } from "./tester-edge";

// Neon's address, as each of its copy buttons gives it.
const direct = "postgresql://u:p%40ss@ep-cool-1.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full";
assert.equal(databaseAddress("postgresql://u:p%40ss@ep-cool-1-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require"), direct);
assert.equal(databaseAddress("psql 'postgresql://u:p%40ss@ep-cool-1.ap-southeast-1.aws.neon.tech/neondb?sslmode=require'"), direct);
for (const bad of ["", "hello", "postgresql://u@host/db", "postgresql://u:p@host"]) assert.throws(() => databaseAddress(bad));

// The stand-in gate reads path rules the way Cloudflare documents them.
for (const [pattern, path, expected] of [
  ["/", "/", true], ["/", "/api", false], ["/how-it-works", "/how-it-works", true], ["/how-it-works", "/how-it-works/", false], ["/how-it-works", "/how-it-works/x", false],
  ["/a/*", "/a/b", true], ["/a/*", "/a/b/c", true], ["/a/*", "/a", false], ["/a/x*z", "/a/xyz", true], ["/a/x*z", "/a/xy", false],
] as const) assert.equal(ruleMatches(pattern, path), expected, `${pattern} and ${path}`);

await buildWelcome();
const work = mkdtempSync(join(tmpdir(), "wattr-setup-"));
const folder = join(work, "deploy/cloudflare");
const bin = join(work, "bin");
mkdirSync(join(folder, "src"), { recursive: true });
mkdirSync(bin);
cpSync("deploy/cloudflare/tester.ts", join(folder, "tester.ts"));
cpSync("deploy/cloudflare/src/public-paths.ts", join(folder, "src/public-paths.ts"));
symlinkSync(resolve("node_modules"), join(work, "node_modules"));
const cloud = join(work, "cloud.json");
const log = join(work, "log.txt");

// A small Cloudflare: accounts, one zone, the gate, and pages answered through it.
const fakeCf = `#!/usr/bin/env node
const fs = require("node:fs");
const [, , ...args] = process.argv;
const db = JSON.parse(fs.readFileSync(${JSON.stringify(cloud)}));
const save = () => fs.writeFileSync(${JSON.stringify(cloud)}, JSON.stringify(db));
const flag = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const out = (value) => { console.log(JSON.stringify(value)); process.exit(0); };
const fail = (text) => { console.error(text); process.exit(1); };
fs.appendFileSync(${JSON.stringify(log)}, args.join(" ") + "\\n");
const at = args.join(" ");
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
if (at === "auth whoami") out({ authenticated: db.signedIn });
if (at.startsWith("auth login")) { db.signedIn = true; save(); process.exit(0); }
if (at.startsWith("zones list")) out(db.zones);
if (account !== "right-account") fail("wrong account " + account);
if (at === "zero-trust organization get") db.org ? out(db.org) : fail("access.api.error.not_enabled");
if (args[0] === "deploy") {
  const state = fs.existsSync(".state.json") ? JSON.parse(fs.readFileSync(".state.json")) : {};
  db.worker = db.worker || { id: "worker-1", name: "wattr-tester" };
  // What strangers could already open while this version was going out.
  db.openAtDeploy = ((db.app || {}).destinations || []).flatMap((d) => (d.overrides || []).map((rule) => rule.path_pattern));
  db.oldVersion = false;
  if ((state.hosts || []).length && !db.app) db.exposed = true;
  db.hosts = state.hosts || []; save(); process.exit(0);
}
const list = (items) => out(Number(flag("--page")) > 1 ? [] : items);
if (at.startsWith("workers list")) list(db.worker ? [db.worker] : []);
if (at.startsWith("zero-trust identity-providers list")) list(db.idps);
if (at.startsWith("zero-trust identity-providers create")) { const item = { id: "otp", ...JSON.parse(flag("--body")) }; db.idps.push(item); save(); out(item); }
if (at.startsWith("zero-trust access policies list")) list(db.policies);
if (at.startsWith("zero-trust access policies create")) { const item = { id: "p" + db.policies.length, name: flag("--name"), decision: flag("--decision"), include: JSON.parse(flag("--include")) }; db.policies.push(item); save(); out(item); }
if (at.startsWith("zero-trust access policies update")) { const item = db.policies.find((p) => p.id === args[4]); if (!db.ignoreUpdates) item.include = JSON.parse(flag("--include")); save(); out(item); }
if (at.startsWith("zero-trust access applications list")) list(db.app ? [{ ...db.app, policies: db.app.policies.map((p) => ({ ...p, name: (db.policies.find((q) => q.id === p.id) || {}).name })) }] : []);
if (at.startsWith("zero-trust access applications create") || at.startsWith("zero-trust access applications update")) { db.app = { id: "app", aud: "a".repeat(64), ...JSON.parse(flag("--body")) }; save(); out(db.app); }
if (at.startsWith("zero-trust access users revoke")) { if (db.revokeFails) fail("server error"); db.revoked.push(flag("--email")); save(); out({}); }
if (at.startsWith("zero-trust access users list")) list(db.users);
fail("unknown command " + at);
`;
const executable = (name: string, text: string) => { writeFileSync(join(bin, name), text); chmodSync(join(bin, name), 0o755); };
executable("cf", fakeCf);
executable("docker", "#!/bin/sh\nexit 0\n");
executable("npm", "#!/bin/sh\nexit 0\n");
// Pages are answered by the real Worker behind a stand-in gate, unless the test opens one up.
const web = join(work, "web.mjs");
writeFileSync(web, `import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { registerHooks } from "node:module";
registerHooks({ resolve: (name, context, next) => name === "cloudflare:workers" ? { url: "data:text/javascript,export class DurableObject {}", format: "module", shortCircuit: true } : next(name, context) });
const { createEdge } = await import(${JSON.stringify(pathToFileURL(resolve("scripts/tester-edge.ts")).href)});
const { default: worker } = await import(${JSON.stringify(pathToFileURL(resolve("deploy/cloudflare/src/index.ts")).href)});
const read = () => JSON.parse(fs.readFileSync(${JSON.stringify(cloud)}));
// The server refuses made-up tokens itself, but nobody without a real one should get as far as waking it.
const env = { COCKPIT: { getByName: () => ({ fetch: async (request) => { fs.appendFileSync(${JSON.stringify(log)}, "WOKEN " + request.method + " " + request.url + "\\n"); return new Response("{}", { status: 401 }); } }) } };
const edge = createEdge({
  rules: () => { const db = read(); return db.rulesIgnored ? [] : db.app.destinations.flatMap((destination) => destination.overrides || []); },
  readPath: (path) => read().tidiesPaths ? "/" + decodeURIComponent(path).toLowerCase().split("/").filter(Boolean).map((part) => part.split(";")[0]).join("/") : path,
  tokenFor: () => undefined,
  loginUrl: () => (read().gateSite || "https://team.cloudflareaccess.com") + "/cdn-cgi/access/login",
  origin: (request) => "https://" + request.headers.host,
  // The version from before the front page was public refuses everyone without a token.
  worker: (request) => read().oldVersion ? Promise.resolve(new Response("{}", { status: 403 })) : worker.fetch(request, env),
});
const server = http.createServer((request, response) => {
  const db = read();
  if (!db.hosts.includes(request.headers.host)) return request.socket.destroy();
  if (db.leak === request.url) return response.end("hello");
  edge(request, response).catch((error) => { console.error(error); response.writeHead(500).end(); });
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
server.unref();
https.request = (options, answer) => http.request({ ...options, host: "127.0.0.1", port: server.address().port, headers: { ...options.headers, host: options.host } }, answer);
globalThis.fetch = async (input) => { if (!read().hosts.includes(new URL(input).hostname)) throw new Error("no such host"); return new Response(); };
// Long waits pass at once.
const wait = globalThis.setTimeout;
globalThis.setTimeout = (work, ms, ...rest) => wait(work, ms >= 5000 ? 0 : ms, ...rest);
`);

type Cloud = Record<string, any>;
const read = (): Cloud => JSON.parse(readFileSync(cloud, "utf8"));
const change = (values: Cloud) => writeFileSync(cloud, JSON.stringify({ ...read(), ...values }));
const invited = () => read().policies.find((item: any) => item.name === "Wattr testers").include.map((rule: any) => rule.email.email).sort();
function tester(...args: string[]) {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", `--import=${web}`, join(folder, "tester.ts"), ...args], {
    encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, HOME: work }, input: "",
  });
  return { ok: result.status === 0, text: result.stdout + result.stderr };
}
const passes = (...args: string[]) => { const result = tester(...args); assert.ok(result.ok, `${args.join(" ")}\n${result.text}`); return result.text; };
const stops = (pattern: RegExp, ...args: string[]) => { const result = tester(...args); assert.ok(!result.ok, `${args.join(" ")} should have stopped`); assert.match(result.text, pattern); };

try {
  writeFileSync(cloud, JSON.stringify({
    signedIn: false, org: null, idps: [{ id: "cf", type: "cloudflare" }], users: [], revoked: [], hosts: [], worker: null, app: null,
    // Someone else's rule on the same account, which must be left alone.
    policies: [{ id: "other", name: "Staff", decision: "allow", include: [{ everyone: {} }] }],
    zones: [{ name: "usewattr.com", account: { id: "right-account" } }],
  }));
  stops(/not a full email/, "setup");
  stops(/not a full email/, "setup", "*@example.com");
  stops(/Free plan/, "setup", "me@example.com");
  assert.equal(read().worker, null, "nothing is uploaded before the account is ready");
  change({ org: { auth_domain: "team.cloudflareaccess.com" } });
  stops(/in a terminal/, "setup", "me@example.com");
  // In a real terminal, the database password must never appear on screen.
  if (existsSync("/usr/bin/expect")) {
    const typed = spawnSync("/usr/bin/expect", ["-c", `set timeout 30
spawn -noecho ${process.execPath} --experimental-strip-types --no-warnings {${join(folder, "tester.ts")}} setup me@example.com
expect "Database address: "
send "postgresql://u:SECRETPW@127.0.0.1:1/neondb\\r"
expect eof`], { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, HOME: work, TERM: "xterm" } });
    assert.match(typed.stdout, /Database address: /);
    assert.match(typed.stdout, /Could not connect/, typed.stdout + typed.stderr);
    assert.doesNotMatch(typed.stdout, /SECRETPW/, "the password was shown on screen");
    assert.ok(!existsSync(join(folder, ".secrets")), "an address that does not work is not kept");
  } else console.log("Skipped the hidden prompt check: this machine has no expect.");
  writeFileSync(join(folder, ".secrets"), "DATABASE_URL=x\n");

  passes("setup", "Me@Example.com");
  let now = read();
  assert.equal(now.exposed, undefined, "no address existed before the gate did");
  assert.deepEqual(now.hosts, ["staging.usewattr.com"]);
  const open = PUBLIC_PATHS.map((path) => ({ behavior: "public", path_pattern: path }));
  assert.deepEqual(now.app.destinations, [{ type: "worker", worker_id: "worker-1", overrides: open }], "one gate over the whole Worker, with the front page's exact paths open");
  assert.ok(PUBLIC_PATHS.every((path) => !path.includes("*")));
  assert.deepEqual(now.openAtDeploy, [], "the front page opens only once the version that knows it is live");
  assert.deepEqual(now.app.allowed_idps, ["otp"], "the email code is the only way to sign in");
  assert.deepEqual(invited(), ["me@example.com"]);
  passes("setup", "me@example.com");
  now = read();
  assert.deepEqual(now.openAtDeploy, [...PUBLIC_PATHS], "publishing again does not close the front page meanwhile");
  assert.equal(now.policies.length, 2, "running setup twice makes nothing twice");
  assert.equal(now.idps.length, 2);
  assert.deepEqual(now.policies[0].include, [{ everyone: {} }], "other rules on the account are untouched");

  passes("invite", "ann@example.com", "bob@example.com");
  assert.deepEqual(invited(), ["ann@example.com", "bob@example.com", "me@example.com"]);
  assert.match(passes("revoke", "ANN@example.com"), /sessions are ended/);
  assert.deepEqual(invited(), ["bob@example.com", "me@example.com"]);
  assert.deepEqual(read().revoked, ["ann@example.com"]);
  const order = readFileSync(log, "utf8").split("\n");
  assert.ok(order.findLastIndex((line) => line.includes("policies update")) < order.findLastIndex((line) => line.includes("users revoke")), "off the list before the session ends");

  // A revoke that only half worked says so.
  change({ revokeFails: true, users: [{ email: "bob@example.com" }] });
  stops(/could NOT be ended/, "revoke", "bob@example.com");
  change({ revokeFails: false, ignoreUpdates: true });
  stops(/did not save the invited list/, "revoke", "me@example.com");
  change({ ignoreUpdates: false });
  passes("revoke", "me@example.com");
  assert.deepEqual(invited(), ["nobody@wattr.invalid"], "removing the last person does not open the gate");
  assert.match(passes("list"), /Nobody is invited/);

  // The check fails loudly when something is open, whatever opened it.
  assert.match(passes("check"), /only the front page[\s\S]*Closed to strangers/);
  // Nor if the gate were to read other spellings of a public path as the real one.
  change({ tidiesPaths: true });
  passes("check");
  change({ tidiesPaths: false });
  assert.doesNotMatch(readFileSync(log, "utf8"), /WOKEN/, "a stranger never wakes the server, whatever they send");
  change({ leak: "/api/me" });
  stops(/Do NOT share/, "check");
  stops(/Do NOT share/, "connect", "app.usewattr.com");
  assert.deepEqual(read().hosts, ["staging.usewattr.com"], "the real address waits until staging is safe");
  change({ leak: null, gateSite: "https://elsewhere.example" });
  stops(/Do NOT share/, "check");
  change({ gateSite: null, leak: "/welcome/..%2fapi%2fme" });
  stops(/Do NOT share[\s\S]*\.\.%2fapi/, "check");
  change({ leak: "/how-it-works" });
  stops(/Do NOT share[\s\S]*answered with no type/, "check");
  change({ leak: null });
  const safe = read();
  const gateWith = (overrides: unknown) => change({ app: { ...safe.app, destinations: [{ type: "worker", worker_id: "worker-1", overrides }] } });

  // Any rule beyond the exact list is reported, and setup removes it before anything else.
  for (const path of ["/*", "/api/*", "/welcome/*", "/portfolio"]) {
    gateWith([...open, { behavior: "public", path_pattern: path }]);
    stops(new RegExp(`opens ${path.replace("*", "\\*")} to everyone`), "check");
  }
  passes("setup", "me@example.com");
  assert.deepEqual(read().openAtDeploy, [...PUBLIC_PATHS]);
  assert.deepEqual(read().app.destinations[0].overrides, open);
  gateWith([...open.slice(1), { behavior: "something-new", path_pattern: "/" }]);
  stops(/did not write/, "check");
  change({ app: { ...safe.app, destinations: [...safe.app.destinations, { type: "public", uri: "staging.usewattr.com/api" }] } });
  stops(/only this Worker/, "check");

  // An environment from before the front page was public: closed until setup, and never half open.
  gateWith(undefined);
  change({ oldVersion: true });
  stops(/not open to everyone yet. Run setup/, "check");
  passes("setup", "me@example.com");
  assert.deepEqual(read().openAtDeploy, []);
  assert.deepEqual(read().app.destinations[0].overrides, open);

  // If the front page will not open, or the last check finds a hole, everything goes back behind sign-in.
  change({ rulesIgnored: true });
  stops(/did not open[\s\S]*back behind sign-in/, "setup", "me@example.com");
  assert.equal(read().app.destinations[0].overrides, undefined);
  change({ rulesIgnored: false, leak: "/api/health" });
  stops(/Do NOT share[\s\S]*back behind sign-in/, "setup", "me@example.com");
  assert.equal(read().app.destinations[0].overrides, undefined);
  change({ leak: null, app: safe.app, policies: safe.policies });

  change({ app: { ...safe.app, destinations: [{ type: "public", uri: "staging.usewattr.com" }] } });
  stops(/does not cover this Worker/, "check");
  change({ app: { ...safe.app, policies: [{ id: "other", precedence: 1 }, ...safe.app.policies] } });
  stops(/other than the invited list/, "check");
  change({ app: safe.app, policies: safe.policies.map((item: any) => item.name === "Wattr testers" ? { ...item, include: [{ email_domain: { domain: "gmail.com" } }] } : item) });
  stops(/more than single email/, "check");
  change({ policies: safe.policies });

  stops(/address under usewattr.com/, "connect", "app.example.com");
  passes("connect", "app.usewattr.com");
  assert.deepEqual(read().hosts, ["staging.usewattr.com", "app.usewattr.com"]);
  passes("offline");
  assert.deepEqual(read().hosts, []);
  assert.ok(existsSync(join(folder, ".secrets")));
  change({ zones: [] });
  stops(/cannot see usewattr.com/, "setup", "me@example.com");

  // The server is placed in Singapore, so a database anywhere else is pointed out, without showing its address.
  const { placementWarning } = await import("../deploy/cloudflare/tester");
  assert.equal(placementWarning(direct), undefined);
  assert.match(placementWarning(direct.replace("ap-southeast-1", "us-east-2"))!, /in us-east-2, and the server runs near ap-southeast-1/);
  assert.match(placementWarning("postgresql://u:secret@db.example.com/x")!, /cannot tell where the database is/);
  assert.doesNotMatch(placementWarning("postgresql://u:secret@ep-cool-1.eu-central-1.aws.neon.tech/x")!, /secret|ep-cool/);
  console.log("Tester setup checks passed.");
} finally {
  rmSync(work, { recursive: true, force: true });
}

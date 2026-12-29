/** The setup and invite script, run against a stand-in for Cloudflare's command line. Nothing here reaches the network. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { databaseAddress } from "../deploy/cloudflare/tester";

// Neon's address, as each of its copy buttons gives it.
const direct = "postgresql://u:p%40ss@ep-cool-1.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full";
assert.equal(databaseAddress("postgresql://u:p%40ss@ep-cool-1-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require"), direct);
assert.equal(databaseAddress("psql 'postgresql://u:p%40ss@ep-cool-1.ap-southeast-1.aws.neon.tech/neondb?sslmode=require'"), direct);
for (const bad of ["", "hello", "postgresql://u@host/db", "postgresql://u:p@host"]) assert.throws(() => databaseAddress(bad));

const work = mkdtempSync(join(tmpdir(), "wattr-setup-"));
const folder = join(work, "deploy/cloudflare");
const bin = join(work, "bin");
mkdirSync(folder, { recursive: true });
mkdirSync(bin);
cpSync("deploy/cloudflare/tester.ts", join(folder, "tester.ts"));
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
// Pages answer the way the gate would, unless the test opens one up.
const web = join(work, "web.mjs");
writeFileSync(web, `import fs from "node:fs";
globalThis.fetch = async (input) => {
  const url = new URL(input); const db = JSON.parse(fs.readFileSync(${JSON.stringify(cloud)}));
  if (!db.hosts.includes(url.hostname)) throw new Error("no such host");
  if (db.leak === url.pathname) return new Response("hello", { status: 200 });
  return new Response(null, { status: 302, headers: { location: (db.gateSite || "https://team.cloudflareaccess.com") + "/cdn-cgi/access/login" } });
};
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
  assert.deepEqual(now.app.destinations, [{ type: "worker", worker_id: "worker-1" }]);
  assert.deepEqual(now.app.allowed_idps, ["otp"], "the email code is the only way to sign in");
  assert.deepEqual(invited(), ["me@example.com"]);
  passes("setup", "me@example.com");
  now = read();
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
  passes("check");
  change({ leak: "/api/me" });
  stops(/Do NOT share/, "check");
  stops(/Do NOT share/, "connect", "app.usewattr.com");
  assert.deepEqual(read().hosts, ["staging.usewattr.com"], "the real address waits until staging is safe");
  change({ leak: null, gateSite: "https://elsewhere.example" });
  stops(/Do NOT share/, "check");
  change({ gateSite: null });
  const safe = read();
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

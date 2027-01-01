/**
 * Runs the invite-only tester environment: `npm run tester -- <command>`.
 *
 *   setup <email>        create everything and put staging online for one address
 *   invite <email> ...   let someone in
 *   revoke <email>       take them off the list and end their open sessions
 *   list                 who is invited
 *   check                prove only the front page is open, and the app is closed to everyone else
 *   connect <host>       serve another address, such as app.usewattr.com
 *   login                sign in to Cloudflare again, with another account
 *   offline              remove every public address; nothing else is deleted
 *
 * Safe to run again: each step looks for what exists before making anything.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statfsSync, writeFileSync } from "node:fs";
import https from "node:https";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { PUBLIC_PATHS } from "./src/public-paths.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = fileURLToPath(new URL("../../", import.meta.url));
const stateFile = `${here}.state.json`;
const secretsFile = `${here}.secrets`;
const welcomeFile = `${here}welcome/files.json`;

const ZONE = "usewattr.com";
const STAGING = `staging.${ZONE}`;
const WORKER = "wattr-tester";
const NAME = "Wattr testers";
/** Access needs at least one rule, so an emptied list holds an address nobody can own. */
const NOBODY = "nobody@wattr.invalid";

type State = { accountId?: string; hosts?: string[]; teamDomain?: string; audience?: string };
const loadState = (): State => existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const saveState = (state: State) => writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
let state = loadState();

class Stop extends Error {}
const say = (text: string) => console.log(text);

function run(command: string, args: string[], options: { cwd?: string } = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? here, stdio: "inherit",
    env: { ...process.env, ...(state.accountId ? { CLOUDFLARE_ACCOUNT_ID: state.accountId } : {}) },
  });
  if (result.status !== 0) throw new Stop(`"${command} ${args[0]}" did not finish. Fix what it says above, then run this again.`);
}

/** Runs a Cloudflare command and returns its answer. */
function cf<T = any>(...args: string[]): T {
  const result = spawnSync("cf", args, {
    cwd: here, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, ...(state.accountId ? { CLOUDFLARE_ACCOUNT_ID: state.accountId } : {}) },
  });
  if (result.status !== 0) {
    const detail = `${result.stderr}\n${result.stdout}`.trim().slice(0, 1_200);
    if (/no authentication token|not logged in/i.test(detail)) throw new Stop("You are not signed in to Cloudflare. Run: npm run tester -- login");
    throw new Stop(`Cloudflare refused "cf ${args.filter((arg) => !arg.startsWith("{")).slice(0, 4).join(" ")}":\n${detail}`);
  }
  const text = result.stdout.trim();
  if (!text) return undefined as T;
  const body = JSON.parse(text);
  return body && typeof body === "object" && !Array.isArray(body) && "result" in body ? body.result : body;
}

/** Every page of a list, so an existing item on page two is never made twice. */
function all<T = any>(...args: string[]): T[] {
  const items: T[] = [];
  for (let page = 1; page <= 50; page += 1) {
    const batch = cf<T[]>(...args, "--page", String(page), "--per-page", "100") ?? [];
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return items;
}

function emailFrom(value: string | undefined) {
  const email = value?.trim().toLowerCase() ?? "";
  if (!/^[^\s@,"'*]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(email) || email === NOBODY) throw new Stop(`"${value ?? ""}" is not a full email address.`);
  return email;
}

/** Reads a line without showing it, so a password never lands on screen or in the shell's history. */
async function askHidden(question: string) {
  if (!process.stdin.isTTY) throw new Stop("Run this in a terminal, so the database address can be entered privately.");
  // The line editor echoes what is typed to its output, so give it one that goes nowhere.
  const nowhere = new Writable({ write: (_chunk, _encoding, done) => done() });
  const lines = createInterface({ input: process.stdin, output: nowhere, terminal: true });
  process.stdout.write(question);
  const answer = await lines.question("");
  lines.close();
  process.stdout.write("\n");
  return answer.trim();
}

/** Accepts what Neon's Connect box copies, including its `psql '...'` form, and uses the direct address. */
export function databaseAddress(input: string) {
  const match = input.match(/postgres(?:ql)?:\/\/[^\s'"]+/);
  if (!match) throw new Stop("That does not look like a database address. It starts with postgresql://");
  const url = new URL(match[0]);
  if (!url.password || url.pathname.length < 2) throw new Stop("That address has no password or database name in it. In Neon, choose \"Show password\" before copying.");
  url.hostname = url.hostname.replace("-pooler.", ".");
  // Encrypted, and checked against the server's certificate.
  url.searchParams.delete("channel_binding");
  url.searchParams.set("sslmode", "verify-full");
  return url.toString();
}

/** Neon's addresses name their region. src/index.ts and cloudflare.config.ts put the server beside this one. */
const DATABASE_REGION = "ap-southeast-1";
/** Warns, without stopping, when the server and its database would run far apart. Never shows the address. */
export function placementWarning(databaseUrl: string) {
  const region = new URL(databaseUrl).hostname.match(/\.([a-z]+(?:-[a-z]+)+-\d+)\.(?:aws|azure)\.neon\.tech$/)?.[1];
  if (region === DATABASE_REGION) return undefined;
  return `${region ? `The database is in ${region}` : "This cannot tell where the database is"}, and the server runs near ${DATABASE_REGION} (Singapore). Far apart, every page is slow. See "Where it runs" in deploy/cloudflare/README.md.`;
}

function checkPlacement() {
  const address = readFileSync(secretsFile, "utf8").match(/^DATABASE_URL="(.+)"$/m)?.[1];
  const warning = address && placementWarning(address);
  say(warning ? `\nWarning: ${warning}` : "The database is in Singapore, beside the server.");
}

async function ensureSecrets() {
  if (existsSync(secretsFile)) return;
  say("\nPaste the database address from Neon. It stays hidden, and is kept only on this Mac and in Cloudflare.");
  const databaseUrl = databaseAddress(await askHidden("Database address: "));
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 15_000 });
  try {
    await client.connect();
    const tables = await client.query("SELECT count(*)::int AS count FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema') AND table_type = 'BASE TABLE'");
    const marked = await client.query("SELECT to_regclass('wattr_sandbox.marker') IS NOT NULL AS marked");
    if (tables.rows[0].count > 0 && !marked.rows[0].marked) throw new Stop("That database already has tables in it. Use a new, empty one: this environment erases its database every night.");
  } catch (error) {
    if (error instanceof Stop) throw error;
    throw new Stop(`Could not connect to that database: ${(error as Error).message}`);
  } finally {
    await client.end().catch(() => {});
  }
  writeFileSync(secretsFile, [
    `DATABASE_URL="${databaseUrl}"`,
    `SESSION_SECRET="${randomBytes(32).toString("hex")}"`,
    `MESSAGE_ENCRYPTION_KEY="${randomBytes(32).toString("base64")}"`,
    `RESET_SECRET="${randomBytes(32).toString("hex")}"`, "",
  ].join("\n"), { mode: 0o600 });
  say("Database reached. New secrets made for this environment.");
}

function ensureAccount() {
  if (!cf<{ authenticated?: boolean }>("auth", "whoami")?.authenticated) {
    say("\nSign in to Cloudflare in the browser window that opens, and approve the request.");
    run("cf", ["auth", "login"]);
  }
  // The account that owns the domain, whichever others this login can also see.
  const zone = cf<any[]>("zones", "list", "--name", ZONE)?.find((item) => item.name === ZONE);
  if (!zone) throw new Stop(`This Cloudflare login cannot see ${ZONE}. Sign in with the account that manages it: npm run tester -- login`);
  state = { ...state, accountId: zone.account.id };
  saveState(state);
  say(`Using the Cloudflare account that owns ${ZONE}.`);
}

function ensureTeamDomain() {
  let domain: string | undefined;
  try {
    domain = cf<{ auth_domain?: string }>("zero-trust", "organization", "get")?.auth_domain;
  } catch (error) {
    if (!/access.api.error.not_enabled|not enabled|not found|9999|404/i.test((error as Error).message)) throw error;
  }
  if (!domain) {
    throw new Stop([
      "Cloudflare's sign-in gate is not switched on for this account yet. It takes about two minutes:",
      "  1. Open https://one.dash.cloudflare.com and choose this account.",
      "  2. Pick any team name, then the Free plan ($0). Cloudflare asks for a card but does not charge it.",
      "  3. Run this command again. It carries on from here.",
    ].join("\n"));
  }
  return `https://${domain}`;
}

const workerId = () => all<{ id: string; name: string }>("workers", "list").find((item) => item.name === WORKER)?.id;
const findPolicy = () => all<any>("zero-trust", "access", "policies", "list").find((item) => item.name === NAME);
const findApp = () => all<any>("zero-trust", "access", "applications", "list").find((item) => item.name === NAME);

function invitedEmails(policy: any): string[] {
  return (policy?.include ?? []).map((rule: any) => rule.email?.email).filter((email: unknown) => typeof email === "string" && email !== NOBODY).sort();
}

function savePolicy(emails: string[], policy?: any) {
  const include = JSON.stringify((emails.length ? emails : [NOBODY]).map((email) => ({ email: { email } })));
  const args = ["--name", NAME, "--decision", "allow", "--include", include, "--session-duration", "24h"];
  if (policy) cf("zero-trust", "access", "policies", "update", policy.id, ...args);
  else cf("zero-trust", "access", "policies", "create", ...args);
  const saved = findPolicy();
  if (JSON.stringify(invitedEmails(saved)) !== JSON.stringify([...emails].sort())) throw new Stop("Cloudflare did not save the invited list as asked. Check it with: npm run tester -- list");
  return saved;
}

/** The paths the gate lets anyone open, or undefined if it holds any rule this script would not have written. */
function openPaths(app: any): string[] | undefined {
  const paths: string[] = [];
  for (const destination of app?.destinations ?? []) {
    for (const rule of destination.overrides ?? []) {
      if (rule.behavior !== "public" || typeof rule.path_pattern !== "string") return undefined;
      paths.push(rule.path_pattern);
    }
  }
  return paths.sort();
}

/** Writes the one gate in front of the whole Worker, with only the given paths open to everyone. */
function saveGate(open: readonly string[]) {
  const codes = all<any>("zero-trust", "identity-providers", "list").find((item) => item.type === "onetimepin")
    ?? cf("zero-trust", "identity-providers", "create", "--body", JSON.stringify({ name: "Email code", type: "onetimepin", config: {} }));
  const policy = findPolicy();
  if (!policy) throw new Stop("The invited list is missing. Run setup again.");
  const worker = workerId();
  if (!worker) throw new Stop(`The ${WORKER} Worker is missing. Run setup again.`);
  // Attached to the Worker itself, so it covers every address the Worker ever gets.
  const body = JSON.stringify({
    type: "self_hosted", name: NAME,
    destinations: [{ type: "worker", worker_id: worker, ...(open.length ? { overrides: open.map((path) => ({ behavior: "public", path_pattern: path })) } : {}) }],
    allowed_idps: [codes.id], auto_redirect_to_identity: true, session_duration: "24h", app_launcher_visible: false,
    http_only_cookie_attribute: true, same_site_cookie_attribute: "lax", policies: [{ id: policy.id, precedence: 1 }],
  });
  const existing = findApp();
  const app = existing ? cf("zero-trust", "access", "applications", "update", existing.id, "--body", body) : cf("zero-trust", "access", "applications", "create", "--body", body);
  verifyGate(open);
  return app.aud as string;
}

/**
 * Before a new version is uploaded, the gate keeps open only what was open and
 * still should be. Newly public paths wait until the version that knows them is live.
 */
function ensureGate(email: string) {
  const policy = findPolicy();
  if (!policy) savePolicy([email]);
  else if (!invitedEmails(policy).includes(email)) savePolicy([...invitedEmails(policy), email], policy);
  const open = openPaths(findApp()) ?? [];
  return saveGate(PUBLIC_PATHS.filter((path) => open.includes(path)));
}

/** Reads the gate back from Cloudflare rather than trusting that it was saved. */
function verifyGate(open: readonly string[] = PUBLIC_PATHS) {
  const app = findApp();
  const worker = workerId();
  const problems: string[] = [];
  if (!app) problems.push("there is no gate");
  else {
    if (app.destinations?.length !== 1 || app.destinations[0].type !== "worker" || !worker || app.destinations[0].worker_id !== worker) problems.push("the gate does not cover this Worker, and only this Worker");
    const found = openPaths(app);
    if (!found) problems.push("the gate has a path rule this script did not write");
    else if (JSON.stringify(found) !== JSON.stringify([...open].sort())) {
      const extra = found.filter((path) => !open.includes(path));
      problems.push(extra.length ? `the gate opens ${extra.join(", ")} to everyone` : "the front page is not open to everyone yet. Run setup to open it");
    }
    if (app.policies?.length !== 1 || app.policies[0].name !== NAME) problems.push("the gate has rules other than the invited list");
    if (app.allowed_idps?.length !== 1) problems.push("the gate allows a sign-in method other than the email code");
  }
  const policy = findPolicy();
  if (policy?.decision !== "allow" || (policy.include ?? []).some((rule: any) => Object.keys(rule).join() !== "email")) problems.push("the invited list contains more than single email addresses");
  if (problems.length) throw new Stop(`The gate is not set up safely: ${problems.join("; ")}.`);
}

function deploy(message: string) {
  run("cf", ["deploy", "--secrets-file", ".secrets", "--message", message]);
}

function buildImage() {
  if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) throw new Stop("Open Docker Desktop, wait until it says it is running, then run this again.");
  const disk = statfsSync(here);
  if (disk.bavail * disk.bsize < 1.5e9) throw new Stop("This Mac needs about 1.5 GB free to build and upload the app.");
  run("npm", ["run", "build:tester"], { cwd: root });
}

type Probe = { host: string; path: string; method?: string; headers?: Record<string, string> };
type Answer = { status: number; location: string; type: string; cookie: boolean; body: string };

/** Sends the path exactly as written. fetch() would tidy the disguised ones first, and test nothing. */
function ask({ host, path, method = "GET", headers = {} }: Probe): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = https.request({ host, path, method, headers, agent: false, signal: AbortSignal.timeout(20_000) }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => resolve({
        status: response.statusCode ?? 0, location: response.headers.location ?? "", type: response.headers["content-type"] ?? "",
        cookie: Boolean(response.headers["set-cookie"]), body: Buffer.concat(chunks).toString("latin1"),
      }));
    });
    request.on("error", reject);
    request.end();
  });
}

const PAGE_TYPES: Record<string, string> = { css: "text/css", js: "text/javascript", png: "image/png" };
/** Undefined when a public path answered with its own static file, and otherwise what is wrong with it. */
function publicProblem(path: string, answer: Answer) {
  if (answer.status !== 200) return `answered ${answer.status} instead of the front page`;
  if (!answer.type.startsWith(PAGE_TYPES[path.split(".")[1]] ?? "text/html")) return `answered with ${answer.type || "no type"}`;
  if (answer.cookie) return "set a cookie";
  if (/\/api\/|\/assets\/|session-check/.test(answer.body)) return "contains part of the app";
}

/** Other spellings of public paths, and ways of climbing out of one, that must never lead into the app. */
const DISGUISED = [
  "//", "/./", "/%2e/", "/%2f", "/;x", "/index.html", "//how-it-works", "/how-it-works/", "/HOW-IT-WORKS", "/how%2dit%2dworks", "/how-it-works;x", "/how-it-works%00",
  "/how-it-works/api/me", "/how-it-works/../api/me", "/how-it-works/%2e%2e/api/me", "/how-it-works%2f..%2fapi%2fme", "/%2e%2e/api/me", "//api/me", "/%2fapi/me", "/API/me", "/api%2fme",
  "/welcome", "/welcome/", "/welcome/files.json", "/welcome/app.js/", "/welcome/app.js/x", "/welcome/app.js.map", "/welcome/../api/me", "/welcome/%2e%2e/api/me", "/welcome/..%2fapi%2fme",
  "/welcome/%252e%252e/api/me", "/welcome/..\\api\\me", "/welcome/app.js/../../api/me", "/welcome/app.js%2f..%2f..%2fapi%2fme",
];

/**
 * A stranger's view, from both sides: the front page opens and is only that,
 * and with no code, or with made-up credentials, nothing else answers.
 */
async function check(hosts = state.hosts ?? []) {
  if (!hosts.length) throw new Stop("No address is online yet. Run setup first.");
  verifyGate();
  const forged = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from('{"email":"boss@usewattr.com"}').toString("base64url")}.x`;
  const headers: Record<string, string>[] = [
    {}, { "X-Requested-With": "XMLHttpRequest" },
    { "Cf-Access-Jwt-Assertion": forged, Cookie: `CF_Authorization=${forged}`, "Cf-Access-Authenticated-User-Email": "boss@usewattr.com", "x-test-user-id": "wattr-owner" },
  ];
  const failures: string[] = [];
  /** Tries every request, a few at a time, and records what is wrong with each answer. */
  const tryAll = async (probes: Probe[], problem: (answer: Answer, probe: Probe) => string | undefined) => {
    const queue = [...probes];
    await Promise.all(Array.from({ length: 12 }, async () => {
      for (let probe = queue.shift(); probe; probe = queue.shift()) {
        const name = `${probe.method ?? "GET"} https://${probe.host}${probe.path}`;
        try {
          // A dropped connection says nothing about the gate, so ask once more.
          const wrong = problem(await ask(probe).catch(() => ask(probe)), probe);
          if (wrong) failures.push(`${name} ${wrong}`);
        } catch (error) {
          failures.push(`${name} could not be checked (${(error as Error).message})`);
        }
      }
    }));
    return probes.length;
  };
  const each = (paths: readonly string[], method?: string): Probe[] => hosts.flatMap((host) => paths.flatMap((path) => headers.map((extra) => ({ host, path, method, headers: extra }))));

  const pages = new Set<string>();
  const opened = await tryAll(each(PUBLIC_PATHS), (answer, { path }) => {
    const wrong = publicProblem(path, answer);
    if (!wrong) pages.add(answer.body);
    return wrong;
  });
  const toSignIn = (answer: Answer) => answer.status >= 300 && answer.status < 400 && answer.location.startsWith(`${state.teamDomain}/`);
  const refused = (statuses: number[]) => (answer: Answer) => toSignIn(answer) || statuses.includes(answer.status) ? undefined : `answered ${answer.status}`;
  let closed = await tryAll(each(["/portfolio", "/logo.svg", "/wattr-icon.png", "/assets/index.js", "/demo/sandbox", "/api/health", "/api/me", "/session-check", "/internal/reset"]), refused([401, 403]));
  // Cloudflare may tidy a disguised path into the real one before it gets here. Then the page itself is the right answer, to the byte.
  closed += await tryAll(each(DISGUISED), (answer) => answer.status === 200 && pages.has(answer.body) ? undefined : refused([400, 401, 403, 404])(answer));
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) closed += await tryAll(each(PUBLIC_PATHS, method), refused([400, 401, 403, 405]));
  if (failures.length) throw new Stop(`Do NOT share the link. ${failures.length} of ${opened + closed} checks failed:\n- ${[...new Set(failures)].slice(0, 12).join("\n- ")}`);
  say(`\nOpen to everyone: only the front page (${PUBLIC_PATHS.join(", ")}), and it is only static files.\nClosed to strangers: ${closed} other requests to ${hosts.join(" and ")} were all sent to sign-in or refused.`);
}

/** A new address needs a few minutes for its certificate, so wait rather than report a false alarm. */
async function waitForAddress(host: string) {
  say(`Waiting for https://${host} to come online. This can take a few minutes.`);
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (await fetch(`https://${host}/`, { redirect: "manual", signal: AbortSignal.timeout(10_000) }).then((response) => response.status < 500, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
  throw new Stop(`https://${host} is not answering yet. Wait a few minutes, then run: npm run tester -- check`);
}

/** A change to the gate takes a little while to reach every Cloudflare location. */
async function waitForFrontPage(hosts: string[]) {
  let waiting = "";
  for (let attempt = 0; attempt < 24; attempt += 1) {
    waiting = "";
    for (const host of hosts) for (const path of PUBLIC_PATHS) {
      waiting ||= await ask({ host, path }).then((answer) => publicProblem(path, answer), (error: Error) => error.message).then((problem) => problem ? `https://${host}${path} ${problem}` : "");
    }
    if (!waiting) return;
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
  throw new Stop(`The front page did not open: ${waiting}.`);
}

/**
 * The version that refuses everything but the front page goes live first, and
 * only then does the gate open those paths. If anything looks wrong after that,
 * the whole address goes back behind sign-in.
 */
async function putOnline(host: string) {
  verifyGate(PUBLIC_PATHS.filter((path) => openPaths(findApp())?.includes(path)));
  state = { ...state, hosts: [...new Set([...(state.hosts ?? []), host])] };
  saveState(state);
  deploy(`Serve ${host}`);
  await waitForAddress(host);
  try {
    saveGate(PUBLIC_PATHS);
    say("Opening the front page to everyone. The app stays behind sign-in.");
    await waitForFrontPage(state.hosts!);
    await check();
  } catch (error) {
    try {
      saveGate([]);
    } catch (second) {
      throw new Stop(`${(error as Error).message}\n\nThe front page could NOT be closed again: ${(second as Error).message}\nTake the address down now: npm run tester -- offline`);
    }
    throw new Stop(`${(error as Error).message}\n\nEvery path is back behind sign-in, the front page included. Run setup to try again.`);
  }
}

const commands: Record<string, (args: string[]) => Promise<void> | void> = {
  async setup([address]) {
    const email = emailFrom(address);
    ensureAccount();
    const teamDomain = ensureTeamDomain();
    await ensureSecrets();
    checkPlacement();
    buildImage();
    if (!workerId()) {
      say("\nUploading the app. It has no public address yet.");
      deploy("First upload, no public address");
    }
    const audience = ensureGate(email);
    state = { ...state, teamDomain, audience };
    saveState(state);
    say("\nThe gate is on. Adding the staging address behind it.");
    await putOnline(STAGING);
    say(`\nReady: https://${STAGING}\nOnly ${invitedEmails(findPolicy()).join(", ")} can sign in.`);
  },
  invite(args) {
    if (!args.length) throw new Stop("Add at least one email address.");
    const wanted = args.map(emailFrom);
    const policy = findPolicy();
    if (!policy) throw new Stop("Run setup first.");
    const saved = savePolicy([...new Set([...invitedEmails(policy), ...wanted])], policy);
    say(`Invited: ${invitedEmails(saved).join(", ")}\nNo email was sent. Share the link yourself: ${(state.hosts ?? []).map((host) => `https://${host}`).join(" or ")}`);
  },
  revoke([address]) {
    const email = emailFrom(address);
    const policy = findPolicy();
    const current = invitedEmails(policy);
    // Off the list first, so ending the session cannot be followed by a new one.
    if (current.includes(email)) savePolicy(current.filter((item) => item !== email), policy);
    else say(`${email} was not on the list. Ending any open sessions anyway.`);
    try {
      cf("zero-trust", "access", "users", "revoke", "--email", email, "--force");
    } catch (error) {
      const known = all<any>("zero-trust", "access", "users", "list").some((user) => user.email?.toLowerCase() === email);
      if (known) throw new Stop(`${email} is off the list, but their open session could NOT be ended. Run this again.\n${(error as Error).message}`);
      return say(`${email} is off the list. They had never signed in, so there was no session to end.`);
    }
    say(`${email} is off the list and their sessions are ended. An open page closes within about a minute.`);
  },
  list() {
    const emails = invitedEmails(findPolicy());
    say(emails.length ? emails.join("\n") : "Nobody is invited.");
  },
  check: () => check(),
  login: () => run("cf", ["auth", "login", "--force"]),
  async connect([host]) {
    if (!host || !new RegExp(`^[a-z0-9-]+\\.${ZONE.replace(".", "\\.")}$`).test(host)) throw new Stop(`Give an address under ${ZONE}, such as app.${ZONE}.`);
    if (!state.audience) throw new Stop("Run setup first.");
    // Never go live on an address while the one already online has a problem.
    await check();
    buildImage();
    await putOnline(host);
    say(`\nReady: https://${host}`);
  },
  offline() {
    // Taking the address down must work from a fresh copy too, and a deploy needs these files.
    if (!existsSync(welcomeFile)) buildImage();
    state = { ...state, hosts: [] };
    saveState(state);
    deploy("Offline");
    say("Offline. No public address is left. Run setup to bring staging back.");
  },
};

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  const [name = "", ...args] = process.argv.slice(2);
  const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (!command) {
    say("Commands: setup <email>, invite <email>, revoke <email>, list, check, connect <host>, login, offline");
    process.exit(name ? 1 : 0);
  }
  try {
    await command(args);
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    console.error(`\n${error.message}`);
    process.exit(1);
  }
}

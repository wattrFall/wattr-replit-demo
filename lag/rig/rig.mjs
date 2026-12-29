// The real tester image, limited like Cloudflare's "basic" (1/4 vCPU, 1 GiB), on a throwaway TLS Postgres.
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import http from "node:http";
import { delayProxy } from "./delay.mjs";
export const L = "/private/tmp/claude-501/s/459251368674/scratchpad/lag";
export const median = (v) => { const s = [...v].sort((a, b) => a - b); return Math.round(s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2); };
export const show = (v) => `${median(v)} (${Math.round(Math.min(...v))}-${Math.round(Math.max(...v))})`;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (...a) => execFileSync("docker", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const issuer = "https://wattr-test.cloudflareaccess.com", audience = randomBytes(32).toString("hex");
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwks = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "key-1", alg: "RS256", use: "sig" }] };
const part = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
export function token(email) { const now = Math.floor(Date.now() / 1000); const b = `${part({ alg: "RS256", kid: "key-1" })}.${part({ iss: issuer, aud: [audience], sub: email, email, iat: now, nbf: now, exp: now + 36000 })}`; return `${b}.${sign("RSA-SHA256", Buffer.from(b), privateKey).toString("base64url")}`; }
export async function startRig({ image, dbRtt = 175, userRtt = 200, cpus = "0.25", label }) {
  const name = `wattr-lag-${label}`.replace(/[^a-z0-9-]/g, "-"), db = `lag_${label}_${Date.now()}`.replace(/[^a-z0-9_]/g, "_");
  docker("exec", "wattr-lag-pg", "createdb", "-U", "postgres", db);
  const pgProxy = await delayProxy({ port: 0, target: 55441, rtt: dbRtt });
  const dir = `${L}/keys-${label}`; mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/keys.mjs`, `const real=globalThis.fetch;globalThis.fetch=(u,i)=>String(u)===${JSON.stringify(issuer + "/cdn-cgi/access/certs")}?Promise.resolve(Response.json(${JSON.stringify(jwks)})):real(u,i);`);
  const pass = readFileSync(`${L}/pgpass`, "utf8").trim();
  const env = { WATTR_TESTER_MODE: "true", ACCESS_TEAM_DOMAIN: issuer, ACCESS_AUD: audience, PUBLIC_APP_URL: "https://staging.example.test", RESET_SECRET: randomBytes(32).toString("hex"), SESSION_SECRET: randomBytes(32).toString("hex"), MESSAGE_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    DATABASE_URL: `postgres://postgres:${pass}@host.docker.internal:${pgProxy.port}/${db}?sslmode=verify-full`, NODE_EXTRA_CA_CERTS: "/tls/server.crt", NODE_OPTIONS: "--import=/keys/keys.mjs" };
  spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
  const created = spawnSync("docker", ["create", "--name", name, "--memory", "1g", "--cpus", String(cpus), "-p", "127.0.0.1::8080", "-v", `${dir}:/keys:ro`, "-v", `${L}/tls/server.crt:/tls/server.crt:ro`, ...Object.keys(env).flatMap((k) => ["-e", k]), image], { env: { ...process.env, ...env }, encoding: "utf8" });
  if (created.status) throw new Error(created.stderr);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 6 });
  let direct = 0; const front = {};
  const raw = (port, path, { method = "GET", jwt, body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const started = performance.now(); let first;
    const q = http.request({ host: "127.0.0.1", port, path, method, agent, headers: { ...(jwt ? { "Cf-Access-Jwt-Assertion": jwt } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers } }, (s) => { first = performance.now(); const chunks = []; s.on("data", (c) => chunks.push(c)); s.on("end", () => { const text = Buffer.concat(chunks).toString(); let json; try { json = JSON.parse(text); } catch {} resolve({ ms: performance.now() - started, ttfb: first - started, status: s.statusCode, json, text, headers: s.headers, bytes: text.length }); }); });
    q.on("error", reject); if (body) q.write(JSON.stringify(body)); q.end();
  });
  const rig = { name, db, env, pgProxy, agent,
    async boot() { // like the Worker: start, then ask every 250 ms until something answers
      const t = performance.now(); docker("start", name);
      direct = Number(docker("port", name, "8080/tcp").split(":").pop());
      front.proxy?.close(); front.proxy = await delayProxy({ port: 0, target: direct, rtt: userRtt });
      for (;;) { try { await raw(direct, "/api/health"); break; } catch { if (performance.now() - t > 90000) throw new Error(docker("logs", name)); await sleep(250); } }
      return performance.now() - t; },
    stop() { docker("stop", "-t", "3", name); agent.destroy(); rig.agent = agent; },
    call: (path, o) => raw(front.proxy.port, path, o), logs: () => docker("logs", name),
    sql: (q) => docker("exec", "wattr-lag-pg", "psql", "-U", "postgres", "-d", db, "-Atc", q),
    queries(on) { docker("exec", "wattr-lag-pg", "psql", "-U", "postgres", "-qc", `ALTER DATABASE ${db} SET log_statement = '${on ? "all" : "none"}'`); },
    logged(since) { const out = spawnSync("docker", ["logs", "--since", since, "wattr-lag-pg"], { encoding: "utf8" }); return (out.stderr + out.stdout).split("\n").filter((l) => l.includes(`[${db}]`) && /LOG:\s+(statement|execute)/.test(l)); },
    get frontPort() { return front.proxy.port; },
    async close() { spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" }); front.proxy?.close(); pgProxy.close(); agent.destroy(); spawnSync("docker", ["exec", "wattr-lag-pg", "dropdb", "-U", "postgres", "--force", db]); } };
  return rig;
}

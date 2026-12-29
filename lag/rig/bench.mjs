// bench.mjs <label> <image> <dbRtt> [cpus] [parts] : medians for one variant
import { writeFileSync } from "node:fs";
import { startRig, token, show, median, sleep, L } from "./rig.mjs";
const [label, image, dbRtt, cpus = "0.25", parts = "cold,warm,pause"] = process.argv.slice(2);
const rig = await startRig({ image, dbRtt: Number(dbRtt), cpus, label });
const out = { label, image, dbRtt: Number(dbRtt), cpus, raw: {} };
const jwt = token("jane.tan@example.com");
const F = "sfo-01";
const get = async (key, path, o = {}) => { const r = await rig.call(path, { jwt, ...o }); if (r.status >= 400) throw new Error(`${path} ${r.status} ${r.text.slice(0, 200)}`); if (key) (out.raw[key] ??= []).push(r.ms); return r; };
try {
  out.raw["first ever boot (empty database)"] = [await rig.boot()];
  await get(null, "/api/me");
  const tickets = (await get(null, `/api/tickets/facilities/${F}`)).json.tickets;
  const conversations = (await get(null, `/api/messages/facilities/${F}/conversations`)).json;
  const open = conversations.find((c) => c.kind === "RECORD") ?? conversations[0];
  if (parts.includes("cold")) for (let i = 0; i < 5; i += 1) {
    rig.stop(); await sleep(500);
    const boot = await rig.boot(); (out.raw["cold: container start to first answer"] ??= []).push(boot);
    const t = performance.now(); await get(null, "/"); const [me] = await Promise.all([get("cold: first /api/me", "/api/me"), get(null, "/api/facilities")]); await get("cold: first tickets list", `/api/tickets/facilities/${F}`);
    (out.raw["cold: start to tickets data"] ??= []).push(boot + performance.now() - t);
  }
  if (parts.includes("warm")) {
    const list = { health: "/api/health", me: "/api/me", facilities: "/api/facilities", "tickets list": `/api/tickets/facilities/${F}`, "ticket detail": `/api/tickets/${tickets[0].id}`, "conversation list": `/api/messages/facilities/${F}/conversations`, people: `/api/messages/facilities/${F}/people`, "open conversation": `/api/messages/conversations/${open.id}`, handover: `/api/facilities/${F}/handover` };
    for (const path of Object.values(list)) await get(null, path);
    for (let i = 0; i < 9; i += 1) for (const [key, path] of Object.entries(list)) { await get(key, path); }
    for (let i = 0; i < 7; i += 1) await get("send a message", `/api/messages/conversations/${open.id}/messages`, { method: "POST", body: { body: `Sample ${i}` } });
    for (let i = 0; i < 7; i += 1) { const t = performance.now(); await get(null, "/"); await Promise.all([get(null, "/api/me"), get(null, "/api/facilities")]); await get(null, `/api/tickets/facilities/${F}`); (out.raw["warm load: page to tickets data"] ??= []).push(performance.now() - t); }
  }
  if (parts.includes("pause")) for (let i = 0; i < 8; i += 1) { await sleep(15000); const before = rig.pgProxy.connections; await get("tickets refresh after 15 s", `/api/tickets/facilities/${F}`); (out.raw["  new connections per refresh"] ??= []).push(rig.pgProxy.connections - before); }
  if (parts.includes("long")) for (const s of [60, 120]) { await sleep(s * 1000); await get(`tickets after ${s} s`, `/api/tickets/facilities/${F}`); }
} catch (e) { console.error("FAILED", label, e.message, rig.logs().slice(-1500)); process.exitCode = 1; }
await rig.close();
out.median = Object.fromEntries(Object.entries(out.raw).map(([k, v]) => [k, median(v)]));
writeFileSync(`${L}/results/${label}.json`, JSON.stringify(out, null, 1));
console.log(`\n== ${label}  image=${image} dbRtt=${dbRtt} cpus=${cpus}`); for (const [k, v] of Object.entries(out.raw)) console.log(`${k.padEnd(42)} ${show(v)} n=${v.length}`);

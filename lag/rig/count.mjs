// queries per endpoint and per wake-up, from the database's own log; sequential trips from how much 172 ms of extra distance adds
import { readFileSync } from "node:fs"; import { startRig, token, sleep, L } from "./rig.mjs";
const res = (n) => JSON.parse(readFileSync(`${L}/results/${n}.json`)).median;
const F = "sfo-01", jwt = token("jane.tan@example.com"), counts = {};
for (const [v, image] of [["before", "wattr-lag-tester:before"], ["after", process.argv[2] ?? "wattr-lag-tester:after1"]]) {
  const rig = await startRig({ image, dbRtt: 0, userRtt: 0, cpus: 2, label: `count-${v}` }); const c = counts[v] = {};
  await rig.boot(); const get = async (p, o) => (await rig.call(p, { jwt, ...o })).json;
  const t = (await get(`/api/tickets/facilities/${F}`)).tickets[0].id, open = (await get(`/api/messages/facilities/${F}/conversations`)).find((x) => x.kind === "RECORD").id;
  rig.stop(); rig.queries(true);
  const during = async (work) => { await sleep(1100); const since = new Date().toISOString(); await sleep(50); await work(); await sleep(700); return rig.logged(since).length; };
  c["cold: container start to first answer"] = await during(() => rig.boot());
  for (const [k, p, o] of [["me", "/api/me"], ["facilities", "/api/facilities"], ["tickets list", `/api/tickets/facilities/${F}`], ["ticket detail", `/api/tickets/${t}`], ["conversation list", `/api/messages/facilities/${F}/conversations`], ["people", `/api/messages/facilities/${F}/people`], ["open conversation", `/api/messages/conversations/${open}`], ["handover", `/api/facilities/${F}/handover`], ["send a message", `/api/messages/conversations/${open}/messages`, { method: "POST", body: { body: "Sample" } }]]) c[k] = await during(() => get(p, o));
  await rig.close();
}
const bf = res("before-far"), bn = res("iso-near-db"), af = res("after-far"), an = res("after-near");
console.log("endpoint".padEnd(40), "queries b/a   sequential trips b/a");
for (const k of Object.keys(counts.before)) console.log(k.padEnd(40), `${counts.before[k]} -> ${counts.after[k]}`.padEnd(13), `${((bf[k] - bn[k]) / 172).toFixed(1)} -> ${((af[k] - an[k]) / 172).toFixed(1)}`);

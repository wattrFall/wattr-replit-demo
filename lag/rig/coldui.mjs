import { createRequire } from "node:module"; import { startRig, token, show, sleep, L } from "./rig.mjs";
const { chromium } = createRequire(`${L}/src/package.json`)("playwright");
for (const [name, image, dbRtt] of [["before, far", "wattr-lag-tester:before", 175], ["after code, far", "wattr-lag-tester:after1", 175], ["after code, near", "wattr-lag-tester:after1", 3]]) {
  const rig = await startRig({ image, dbRtt, label: `coldui-${image.split(":")[1]}-${dbRtt}` }); await rig.boot(); const jwt = token("jane.tan@example.com"); await rig.call("/api/me", { jwt });
  const b = await chromium.launch(); const paint = [], shown = [], gap = [];
  for (let i = 0; i < 4; i += 1) { rig.stop(); await sleep(400); const boot = await rig.boot(); const c = await b.newContext(); await c.route((u) => u.hostname === "127.0.0.1", (r) => r.continue({ headers: { ...r.request().headers(), "cf-access-jwt-assertion": jwt } })); const p = await c.newPage(); const t = performance.now(); await p.goto(`http://127.0.0.1:${rig.frontPort}/facilities/sfo-01/tickets`, { waitUntil: "commit" }); await p.locator(".ticket-queue li").first().waitFor(); shown.push(boot + performance.now() - t);
    const m = await p.evaluate(() => ({ fcp: performance.getEntriesByName("first-contentful-paint")[0]?.startTime, ttfb: performance.getEntriesByType("navigation")[0].responseStart })); paint.push(boot + m.fcp); gap.push(m.fcp - m.ttfb); await c.close(); }
  console.log(`${name}: first paint ${show(paint)}, tickets visible ${show(shown)}, first byte to paint ${show(gap)}`); await b.close(); await rig.close();
}

import { createRequire } from "node:module"; import { startRig, token, show, L } from "./rig.mjs";
const { chromium } = createRequire(`${L}/src/package.json`)("playwright");
for (const userRtt of [200, 20]) {
  const rig = await startRig({ image: "wattr-lag-tester:after1", dbRtt: 3, userRtt, label: `empty-${userRtt}` }); await rig.boot(); const jwt = token("jane.tan@example.com"); await rig.call("/api/me", { jwt });
  const b = await chromium.launch(); const paint = [], first = [], assets = [];
  for (let i = 0; i < 5; i += 1) { const c = await b.newContext(); await c.route((u) => u.hostname === "127.0.0.1", (r) => r.continue({ headers: { ...r.request().headers(), "cf-access-jwt-assertion": jwt } })); const p = await c.newPage(); await p.goto(`http://127.0.0.1:${rig.frontPort}/facilities/sfo-01/tickets`); await p.locator(".ticket-queue li").first().waitFor();
    const m = await p.evaluate(() => ({ fcp: performance.getEntriesByName("first-contentful-paint")[0]?.startTime, ttfb: performance.getEntriesByType("navigation")[0].responseStart, kb: performance.getEntriesByType("resource").filter((r) => /\.(js|css)/.test(r.name)).reduce((s, r) => s + r.decodedBodySize, 0) / 1024 })); paint.push(m.fcp); first.push(m.ttfb); assets.push(m.kb); await c.close(); }
  console.log(`user RTT ${userRtt}: first byte ${show(first)}, first paint ${show(paint)}, JS+CSS ${show(assets)} KB uncompressed`); await b.close(); await rig.close();
}

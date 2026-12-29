// ui.mjs <label> <image> <dbRtt> : the console in a real browser, at phone and desktop size
import { writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module"; import http from "node:http";
import { startRig, token, show, median, sleep, L } from "./rig.mjs";
const { chromium } = createRequire(`${L}/src/package.json`)("playwright");
const [label, image, dbRtt] = process.argv.slice(2);
const rig = await startRig({ image, dbRtt: Number(dbRtt), label: `ui-${label}` });
const out = { raw: {}, problems: [], geometry: {} }; const add = (k, v) => (out.raw[k] ??= []).push(v);
mkdirSync(`${L}/shots`, { recursive: true });
const browser = await chromium.launch();
const geometry = (page) => page.evaluate(() => [...document.querySelectorAll("body *")].filter((e) => e.checkVisibility() && !e.closest("svg")).map((e) => { const r = e.getBoundingClientRect(); return `${e.tagName}.${typeof e.className === "string" ? e.className : ""} ${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)},${Math.round(r.height)}`; }));
try {
  await rig.boot();
  const jwt = token("jane.tan@example.com"), agent = new http.Agent({ keepAlive: true, maxSockets: 6 });
  const signedIn = http.createServer((q, r) => { const up = http.request({ host: "127.0.0.1", port: rig.frontPort, path: q.url, method: q.method, headers: { ...q.headers, "cf-access-jwt-assertion": jwt }, agent }, (a) => { r.writeHead(a.statusCode, a.headers); a.pipe(r); }); up.on("error", () => r.destroy()); q.pipe(up); });
  await new Promise((r) => signedIn.listen(0, "127.0.0.1", r));
  for (const [size, viewport] of Object.entries({ "390x844": { width: 390, height: 844 }, "1440x900": { width: 1440, height: 900 } })) {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1, });
    const page = await context.newPage();
    page.on("console", (m) => { if (["error", "warning"].includes(m.type()) && !/WebGL|GPU stall|swiftshader/i.test(m.text())) out.problems.push(`${size} ${m.type()}: ${m.text().slice(0, 200)}`); });
    page.on("pageerror", (e) => out.problems.push(`${size} pageerror: ${e.message}`));
    page.on("response", (r) => { if (r.status() >= 400) out.problems.push(`${size} ${r.status()} ${new URL(r.url()).pathname}`); });
    const base = `http://127.0.0.1:${signedIn.address().port}`, tickets = `${base}/facilities/sfo-01/tickets`;
    const timed = async (key, act, done) => { const t = performance.now(); await act(); await done(); add(`${size} ${key}`, performance.now() - t); };
    const queue = () => page.locator(".ticket-queue li button, .ticket-queue li a").first().waitFor();
    await page.goto(tickets); await queue();
    for (let i = 0; i < 5; i += 1) await timed("warm reload to tickets visible", () => page.reload({ waitUntil: "commit" }), queue);
    out.geometry[`${size} tickets`] = await geometry(page); await page.screenshot({ path: `${L}/shots/${label}-${size}-tickets.png` });
    for (let i = 0; i < 3; i += 1) { const r = await page.waitForResponse((x) => x.url().endsWith("/api/tickets/facilities/sfo-01"), { timeout: 30000 }); await r.finished(); add(`${size} list refresh after 15 s (in page)`, r.request().timing().responseEnd); }
    for (let i = 0; i < 3; i += 1) { await page.goto(tickets); await queue(); await sleep(400); await timed("open a ticket", () => page.locator(".ticket-queue li button, .ticket-queue li a").first().click(), () => page.locator("#ticket-title").waitFor()); }
    await sleep(500); out.geometry[`${size} ticket`] = await geometry(page); await page.screenshot({ path: `${L}/shots/${label}-${size}-ticket.png` });
    const list = () => page.locator("nav[aria-label=Conversations] button").first().waitFor();
    for (let i = 0; i < 3; i += 1) { await timed("messages page to list visible", () => page.goto(`${base}/facilities/sfo-01/messages`, { waitUntil: "commit" }), list); await sleep(400);
      await timed("open a conversation", () => page.locator("nav[aria-label=Conversations] button").nth(1).click(), () => page.locator(".message-list li").first().waitFor()); }
    await sleep(5000); out.geometry[`${size} conversation`] = await geometry(page); await page.screenshot({ path: `${L}/shots/${label}-${size}-conversation.png` });
    for (let i = 0; i < 3; i += 1) { const text = `Sample note ${size} ${i}`; await page.locator(".composer textarea").fill(text); await timed("send a message to shown", () => page.locator(".composer button[type=submit]").click(), () => page.locator(".message-list li", { hasText: text }).waitFor()); }
    if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) out.problems.push(`${size} page scrolls sideways`);
    await context.close();
  }
} catch (e) { console.error("FAILED", e.message, rig.logs().slice(-800)); process.exitCode = 1; }
await browser.close(); setTimeout(() => process.exit(), 8000).unref(); await rig.close();
writeFileSync(`${L}/results/ui-${label}.json`, JSON.stringify(out));
console.log(`== ui ${label} image=${image} dbRtt=${dbRtt}`); for (const [k, v] of Object.entries(out.raw)) console.log(`${k.padEnd(48)} ${show(v)} n=${v.length}`); console.log("problems:", out.problems.length ? [...new Set(out.problems)] : "none");

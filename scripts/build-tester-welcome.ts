/**
 * Builds the public front page of the invite-only copy into one file that ships
 * inside the Worker, deploy/cloudflare/welcome/files.json. There is no folder of
 * assets for Cloudflare to serve by itself: the Worker is the only way to them.
 *
 * The page shares its components and styles with the app. Anything else that
 * comes along is dropped, and the build fails if a trace of the app is left.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import autoprefixer from "autoprefixer";
import postcss from "postcss";
import tailwindcss from "tailwindcss";
import loadConfig from "tailwindcss/loadConfig";
import { build, type Rollup } from "vite";
import { PUBLIC_PATHS } from "../deploy/cloudflare/src/public-paths";

export type WelcomeFile = { path: string; type: string; etag: string; body: string; base64?: true };

const root = fileURLToPath(new URL("..", import.meta.url));
export const WELCOME_FILE = `${root}deploy/cloudflare/welcome/files.json`;
const MAX_BYTES = 450_000;

/** Nothing here may appear in a file a stranger can read. */
const PRIVATE = /\/api\b|\/internal|\/assets\/|\/facilities|\/portfolio\/|\/guest|\/admin|session-check|cdn-cgi|x-test-user|__WATTR|clerk|cloudflareaccess|sourceMappingURL|\/Users\//i;

/** Keeps a rule only if the page could use it: every class it needs is named somewhere in the script. */
function dropUnusedRules(css: string, script: string) {
  const code = script.toLowerCase();
  const used = (selector: string) => {
    // What is inside :is() and :not() is optional, so only the classes outside it decide.
    const required = selector.replace(/\((?:[^()]|\([^()]*\))*\)/g, "");
    return [...required.matchAll(/\.((?:\\.|[\w-])+)/g)].every(([, name]) => code.includes(name.replace(/\\/g, "").toLowerCase()));
  };
  const sheet = postcss.parse(css);
  sheet.walkRules((rule) => {
    if (rule.parent?.type === "atrule" && /keyframes$/.test((rule.parent as postcss.AtRule).name)) return;
    const kept = rule.selectors.filter(used);
    if (kept.length) rule.selectors = kept;
    else rule.remove();
  });
  const animations: string[] = [];
  sheet.walkDecls(/^animation/, (declaration) => { animations.push(declaration.value); });
  sheet.walkAtRules(/keyframes$/, (rule) => { if (!animations.some((value) => value.includes(rule.params))) rule.remove(); });
  // A variable can be used by another one, so look again after each pass.
  for (let dropped = true; dropped;) {
    dropped = false;
    const text = sheet.toString() + script;
    sheet.walkDecls(/^--/, (declaration) => { if (!text.includes(`var(${declaration.prop}`)) { declaration.remove(); dropped = true; } });
  }
  sheet.walkRules((rule) => { if (!rule.nodes.length) rule.remove(); });
  sheet.walkAtRules((rule) => { if (rule.nodes && !rule.nodes.length) rule.remove(); });
  return sheet.toString();
}

export async function buildWelcome() {
  process.env.VITE_TESTER_MODE = "true";
  const result = await build({
    root, configFile: false, publicDir: false, logLevel: "warn",
    plugins: [react()],
    resolve: { alias: { "@": `${root}src` } },
    css: { postcss: { plugins: [
      tailwindcss({ ...loadConfig(`${root}tailwind.config.ts`), content: ["welcome/main.tsx", "components/cockpit/PublicScreens.tsx", "components/cockpit/ChatStory.tsx", "components/cockpit/ui.tsx", "components/tickets/StatusMark.tsx"].map((file) => `${root}src/${file}`) }),
      autoprefixer(),
    ] } },
    build: { write: false, rollupOptions: { input: `${root}src/welcome/main.tsx`, output: { inlineDynamicImports: true } } },
  }) as Rollup.RollupOutput;
  const scripts = result.output.filter((item) => item.type === "chunk");
  const styles = result.output.filter((item) => item.type === "asset");
  if (scripts.length !== 1 || styles.length !== 1 || !styles[0].fileName.endsWith(".css")) {
    throw new Error(`The front page should build into one script and one stylesheet, not ${result.output.map((item) => item.fileName).join(", ")}`);
  }
  const js = scripts[0].code;
  const css = dropUnusedRules(String(styles[0].source), js);
  const icon = await readFile(`${root}public/wattr-icon.png`);

  const digest = (body: string | Buffer) => createHash("sha256").update(body).digest("hex").slice(0, 16);
  const file = (path: string, type: string, body: string | Buffer): WelcomeFile => ({
    path, type, etag: digest(body), body: typeof body === "string" ? body : body.toString("base64"),
    ...(typeof body === "string" ? {} : { base64: true as const }),
  });
  const html = `<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <link rel="icon" type="image/png" href="/welcome/icon.png?v=${digest(icon)}" />
    <title>Wattr Operator Cockpit</title>
    <meta name="description" content="Every open job, and how long it has left. For data centre teams." />
    <link rel="stylesheet" href="/welcome/app.css?v=${digest(css)}" />
    <script type="module" src="/welcome/app.js?v=${digest(js)}"></script>
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>
`;
  const files = [
    file("/", "text/html; charset=utf-8", html),
    file("/how-it-works", "text/html; charset=utf-8", html),
    file("/welcome/app.css", "text/css; charset=utf-8", css),
    file("/welcome/app.js", "text/javascript; charset=utf-8", js),
    file("/welcome/icon.png", "image/png", icon),
  ];
  if (files.map((item) => item.path).join() !== PUBLIC_PATHS.join()) throw new Error("The front page's files and the list of public paths do not match");
  for (const item of files) {
    const found = item.base64 ? undefined : item.body.match(PRIVATE);
    if (found) throw new Error(`${item.path} would make part of the app public: "${item.body.slice(Math.max(0, found.index! - 40), found.index! + 60)}"`);
  }
  const bytes = js.length + css.length + icon.length;
  if (bytes > MAX_BYTES) throw new Error(`The front page is ${bytes} bytes, more than it should ever need`);
  await mkdir(new URL(".", `file://${encodeURI(WELCOME_FILE)}`), { recursive: true });
  await writeFile(WELCOME_FILE, JSON.stringify(files));
  return { files, modules: Object.keys(scripts[0].modules).map((id) => id.replace(root, "")) };
}

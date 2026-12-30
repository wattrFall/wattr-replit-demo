/**
 * Builds everything the tester container needs into deploy/cloudflare/image:
 * the web app in tester mode, the server bundled into one file, and the
 * database scripts. The image then only copies finished files, so it is small,
 * quick to build and quick to wake up. The public front page is built beside it,
 * for the Worker.
 */
import { randomUUID } from "node:crypto";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build as bundle } from "esbuild";
import { build } from "vite";
import { buildWelcome } from "./build-tester-welcome";

const root = fileURLToPath(new URL("..", import.meta.url));
const out = `${root}deploy/cloudflare/image`;

await rm(out, { recursive: true, force: true });
await mkdir(`${out}/server`, { recursive: true });

process.env.VITE_TESTER_MODE = "true";
await buildWelcome();
await Promise.all([
  build({ root, logLevel: "warn", build: { outDir: `${out}/dist`, emptyOutDir: true, chunkSizeWarningLimit: 2_000 } }),
  bundle({
    entryPoints: [`${root}server/index.ts`],
    outfile: `${out}/server/index.mjs`,
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    sourcemap: "linked",
    sourcesContent: false,
    logLevel: "warning",
    // Vite only serves the development page; pg uses its JavaScript driver without the native one.
    external: ["vite", "pg-native"],
    banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
  }),
  // Migrations are read next to the server at runtime, as ../database.
  cp(`${root}database`, `${out}/database`, { recursive: true }),
]);
// The server repeats its database setup when this changes; see server/tester-sandbox.ts.
await writeFile(`${out}/server/build-id`, `${randomUUID()}\n`);
await writeFile(`${out}/package.json`, `${JSON.stringify({ private: true, type: "module" })}\n`);
console.log("Tester image files are ready in deploy/cloudflare/image.");

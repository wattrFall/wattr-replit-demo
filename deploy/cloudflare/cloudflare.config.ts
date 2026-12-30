import { existsSync, readFileSync } from "node:fs";
import { bindings, defineConfig, defineContainer, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/** Written by tester.ts: which addresses are live, and the gate this deploy belongs to. */
const stateFile = new URL("./.state.json", import.meta.url);
const state: { hosts?: string[]; teamDomain?: string; audience?: string } =
  existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const hosts = state.audience ? state.hosts ?? [] : [];

const cockpit = defineContainer({
  name: "wattr-tester-cockpit",
  image: { dockerfile: "./Dockerfile" },
  instanceType: "basic",
  // Testers share one workspace, and one is also the most this can ever cost.
  maxInstances: 1,
  // Beside the database; see HOME in src/index.ts, and "Where it runs" in the README.
  constraints: { regions: ["APAC"] },
});

export default defineConfig({
  worker: {
    name: "wattr-tester",
    entrypoint,
    compatibilityDate: "2026-12-01",
    // No address exists until the gate does, and the default ones never do.
    workersDev: false,
    previewUrls: false,
    domains: hosts,
    // 03:00 in Singapore and Kuala Lumpur.
    triggers: [triggers.scheduled({ schedule: "0 19 * * *" })],
    // Errors only: no record of who visited what.
    observability: { logs: { enabled: true, invocationLogs: false }, redactQueryString: true },
    env: {
      COCKPIT: bindings.durableObject({ worker: "wattr-tester", exportName: "Cockpit" }),
      ACCESS_TEAM_DOMAIN: bindings.text(state.teamDomain ?? "not-set"),
      ACCESS_AUD: bindings.text(state.audience ?? "not-set"),
      PUBLIC_APP_URL: bindings.text(hosts.length ? `https://${hosts.at(-1)}` : "https://not-set.invalid"),
      DATABASE_URL: bindings.secret(),
      SESSION_SECRET: bindings.secret(),
      MESSAGE_ENCRYPTION_KEY: bindings.secret(),
      RESET_SECRET: bindings.secret(),
    },
    exports: { Cockpit: exports.durableObject({ storage: "sqlite", container: cockpit }) },
  },
  containers: [cockpit],
});

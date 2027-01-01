/**
 * Database-free ticket creation boundary test. Node 24:
 * node --experimental-transform-types --test scripts/test-ticket-create-boundaries.ts
 * Calls actual registered route handlers with fake permissions and queries; no app server,
 * real access session, database, network or production secrets.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import type { TicketRouteDependencies } from "../server/ticket-routes.ts";

// Resolve the repo's extensionless TypeScript imports in the native Node test runner.
registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(specifier.startsWith(".") && !specifier.endsWith(".ts") ? specifier + ".ts" : specifier, context);
  },
});
const { registerTicketRoutes } = await import("../server/ticket-routes.ts");
// This process uses its own synthetic key, never an inherited production key.
process.env.MESSAGE_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");

type User = "operator" | "engineer" | "viewer" | "outsider";
function fixture() {
  const posts = new Map<string, Function[]>();
  const reads: string[] = [];
  const writes: Array<{ sql: string; args?: unknown[] }> = [];
  let connections = 0, threads = 0, audits = 0;
  const dependencies = {
    app: {
      get: () => undefined,
      post: (path: string, ...handlers: Function[]) => { posts.set(path, handlers); },
    },
    pool: {
      query: async (sql: string, _args: unknown[]) => {
        reads.push(sql);
        if (/FROM users u WHERE/.test(sql)) return { rows: [{ name: "Synthetic operator" }] };
        if (/SELECT count/.test(sql)) return { rows: [{ count: 0 }] };
        assert.fail("Unexpected query: " + sql);
      },
      connect: async () => {
        connections += 1;
        return {
          query: async (sql: string, args?: unknown[]) => {
            writes.push({ sql, args });
            return { rows: /INSERT INTO tickets/.test(sql) ? [{ number: 42 }] : [] };
          },
          release: () => undefined,
        };
      },
    },
    requireAuth: () => undefined, // Deliberately test only the route after auth.
    organizationId: "synthetic-org",
    facilityPermission: async (user: User, facility: string, capability: string) => {
      if (facility !== "sfo-01" || user === "outsider") return undefined;
      if (capability === "view" || (user === "operator" && capability === "operate") || (user === "engineer" && capability === "engineer")) {
        return { organization_id: "synthetic-org", role: user.toUpperCase(), can_write: user === "operator" || user === "engineer" };
      }
      return undefined;
    },
    requestPermission: async (_req: object, user: User, facility: string) => {
      if (facility !== "sfo-01" || user === "outsider") return undefined;
      return {
        organization_id: "synthetic-org",
        role: user.toUpperCase(),
        can_write: user === "operator" || user === "engineer",
      };
    },
    messaging: {
      access: async () => { assert.fail("Unexpected conversation access"); },
      ensureRecordThread: async () => { threads += 1; return { id: "synthetic-thread", created: true }; },
      audit: async () => { audits += 1; },
    },
  };
  registerTicketRoutes(dependencies as unknown as TicketRouteDependencies);
  const post = posts.get("/api/tickets/facilities/:facilityId")?.at(-1);
  assert.ok(post, "actual ticket create handler registered");
  async function create(user: User, facility: string, body: object) {
    let status = 200, payload: unknown;
    const res = { status: (next: number) => { status = next; return res; }, json: (value: unknown) => { payload = value; return res; } };
    await post!({ userId: user, params: { facilityId: facility }, body }, res, (error: unknown) => { throw error; });
    return { status, payload };
  }
  function noMutation() {
    assert.deepEqual({ reads, writes, connections, threads, audits }, { reads: [], writes: [], connections: 0, threads: 0, audits: 0 });
  }
  return { create, noMutation, reads, writes, connections: () => connections, threads: () => threads };
}
const ticket = { type: "TROUBLE", title: "Synthetic alarm", description: "Sample only" };
for (const [label, severity] of [
  ["boolean true", true], ["boolean false", false], ["array", [1]], ["string array", ["2"]],
  ["numeric string", "1"], ["whitespace string", " 2 "], ["NaN string", "NaN"],
  ["null (also the JSON serialization of NaN)", null], ["unset", undefined],
  ["zero", 0], ["out of range", 4], ["fractional", 1.5], ["object", {}],
] as const) {
  test("malformed severity " + label + " cannot reach any read, transaction or thread", async () => {
    const env = fixture();
    const outcome = await env.create("operator", "sfo-01", { ...ticket, severity });
    assert.equal(outcome.status, 400);
    assert.deepEqual(outcome.payload, { error: "Choose a severity from 1 (most urgent) to 3" });
    env.noMutation();
  });
}
test("malformed category and unauthorized facility or role are rejected without ticket writes", async () => {
  const denied = [
    ["operator", "sfo-01", { ...ticket, type: ["TROUBLE"], severity: 1 }, 400],
    ["operator", "bad/facility", { ...ticket, severity: 1 }, 404],
    ["operator", "lon-02", { ...ticket, severity: 1 }, 404],
    ["outsider", "sfo-01", { ...ticket, severity: 1 }, 404],
    ["viewer", "sfo-01", { ...ticket, severity: 1 }, 403],
  ] as const;
  for (const [user, facility, body, status] of denied) {
    const env = fixture();
    assert.equal((await env.create(user, facility, body)).status, status);
    env.noMutation();
  }
});
test("legitimate numeric severities create a ticket with the exact selected value", async () => {
  for (const [index, user] of [[1, "operator"], [2, "engineer"], [3, "operator"]] as const) {
    const env = fixture();
    assert.equal((await env.create(user, "sfo-01", { ...ticket, severity: index })).status, 201);
    assert.equal(env.connections(), 1);
    assert.equal(env.threads(), 1);
    assert.equal(env.writes.find((query) => /INSERT INTO tickets/.test(query.sql))?.args?.[3], index);
    assert.equal(env.writes.at(-1)?.sql, "COMMIT");
  }
});

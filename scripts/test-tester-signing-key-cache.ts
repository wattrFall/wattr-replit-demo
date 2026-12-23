/**
 * Pure Access signing-key cache regressions. Run with Node 24:
 * node --experimental-strip-types --test scripts/test-tester-signing-key-cache.ts
 * No database, network, live Access issuer, or server is involved.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { createAccessVerifier } from "../server/tester-mode.ts";

const issuer = "https://unit-wattr.cloudflareaccess.com";
const audience = "a".repeat(64);
const origin = 1_760_000_000_000;
const hour = 60 * 60 * 1000;
const retry = 30_000;
const old = generateKeyPairSync("rsa", { modulusLength: 2048 });
const next = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = (key: KeyObject, kid: string) => ({ ...key.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" });
const oldKeys = { keys: [jwk(old.publicKey, "old")] };
const nextKeys = { keys: [jwk(next.publicKey, "next")] };
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
function signed(key: KeyObject, kid: string) {
  const header = encode({ alg: "RS256", kid });
  // Long expiry is deliberate: exercise cache, not token-expiration rejection.
  const claims = encode({ iss: issuer, aud: [audience], sub: "test-person", email: "fixture@example.test", exp: origin / 1000 + 3 * 60 * 60 });
  const payload = header + "." + claims;
  return payload + "." + sign("RSA-SHA256", Buffer.from(payload), key).toString("base64url");
}
const oldToken = signed(old.privateKey, "old");
const nextToken = signed(next.privateKey, "next");

test("an expired key cache fails closed through refresh failure and retry backoff", async (t) => {
  t.mock.method(console, "error", () => {});
  let now = origin, fetches = 0, status = "old";
  const verify = createAccessVerifier({ issuer, audience }, {
    now: () => now,
    fetchKeys: async () => {
      fetches += 1;
      if (status === "offline") throw new Error("synthetic key source unavailable");
      return status === "old" ? oldKeys : nextKeys;
    },
  });
  assert.equal((await verify(oldToken))?.email, "fixture@example.test");
  now += hour - 1;
  assert.equal((await verify(oldToken))?.email, "fixture@example.test", "fresh cache still works");
  assert.equal(fetches, 1);
  now += 1; // exact freshness limit
  status = "offline";
  assert.equal(await verify(oldToken), undefined, "a key at freshness limit cannot authorize after refresh fails");
  assert.equal(fetches, 2);
  now += retry - 1;
  assert.equal(await verify(oldToken), undefined, "the stale key stays denied during retry backoff");
  assert.equal(fetches, 2, "failure does not cause per-request refresh attempts");
  now += 2;
  status = "next";
  assert.equal(await verify(oldToken), undefined, "a retired signing key is no longer accepted after recovery");
  assert.equal((await verify(nextToken))?.email, "fixture@example.test");
  assert.equal(fetches, 3);
});

test("a failed refresh for an unknown key does not erase a still-fresh trusted cache", async (t) => {
  t.mock.method(console, "error", () => {});
  let now = origin, fetches = 0;
  const verify = createAccessVerifier({ issuer, audience }, {
    now: () => now,
    fetchKeys: async () => {
      fetches += 1;
      if (fetches > 1) throw new Error("synthetic refresh unavailable");
      return oldKeys;
    },
  });
  assert.ok(await verify(oldToken));
  now += retry + 1;
  assert.equal(await verify(nextToken), undefined);
  assert.ok(await verify(oldToken), "known key remains usable within the established freshness window");
  assert.equal(fetches, 2);
});

test("concurrent stale requests await one successful refresh and obey its replacement keys", async () => {
  let now = origin, fetches = 0;
  let complete: (keys: object) => void = () => assert.fail("refresh promise was not initialized");
  const verify = createAccessVerifier({ issuer, audience }, {
    now: () => now,
    fetchKeys: async () => {
      fetches += 1;
      if (fetches === 1) return oldKeys;
      return new Promise<object>((resolve) => { complete = resolve; });
    },
  });
  assert.ok(await verify(oldToken));
  now += hour;
  const fromOld = verify(oldToken);
  const fromNew = verify(nextToken);
  assert.equal(fetches, 2, "only one shared refresh");
  complete(nextKeys);
  assert.equal(await fromOld, undefined);
  assert.ok(await fromNew);
  assert.equal(fetches, 2);
});

test("recent failed unknown-key refresh cannot extend cached-key lifetime", async (t) => {
  t.mock.method(console, "error", () => {});
  let now = origin, fetches = 0;
  const verify = createAccessVerifier({ issuer, audience }, {
    now: () => now,
    fetchKeys: async () => {
      fetches += 1;
      if (fetches > 1) throw new Error("synthetic refresh unavailable");
      return oldKeys;
    },
  });
  assert.ok(await verify(oldToken));
  now += hour - 1;
  assert.equal(await verify(nextToken), undefined);
  assert.ok(await verify(oldToken));
  now += 2;
  assert.equal(await verify(oldToken), undefined, "refresh throttling must not authorize expired keys");
  assert.equal(fetches, 2, "no immediate retry after a failed unknown-key refresh");
});

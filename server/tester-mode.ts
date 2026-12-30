/**
 * Tester mode: the hosted, invite-only copy of the cockpit with sample data.
 *
 * Cloudflare Access stands in front and emails a code to approved addresses.
 * This server does not take that on trust: every request, pages and API alike,
 * must carry the token Access signs for this one application. Someone who finds
 * another way to reach the server still gets nothing.
 *
 * Tester mode also keeps no product analytics, stores no uploads and talks to
 * no outside service. It refuses to start half configured, rather than running
 * with one of those protections missing.
 */
import { createHash, createPublicKey, timingSafeEqual, verify, type JsonWebKey, type KeyObject } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

export type TesterConfig = { issuer: string; audience: string; resetSecret: string };
export type TesterIdentity = { userId: string; displayName: string };

/** Settings that would sign people in another way, or send data somewhere else. */
const FORBIDDEN_SETTINGS = [
  "CLERK_SECRET_KEY", "CLERK_PUBLISHABLE_KEY", "WATTR_OWNER_USER_ID",
  "SLACK_SIGNING_SECRET", "TEAMS_OUTGOING_WEBHOOK_SECRET", "ASK_WATTR_MODEL_URL", "ASK_WATTR_MODEL_API_KEY",
] as const;

export const RESET_PATH = "/internal/reset";
export const RESET_HEADER = "x-wattr-reset-secret";

/** Undefined when tester mode is off. Throws when it is on but not safe to run. */
export function testerConfig(env: NodeJS.ProcessEnv = process.env): TesterConfig | undefined {
  const flag = env.WATTR_TESTER_MODE;
  if (flag === undefined || flag === "" || flag === "false") return undefined;
  const problems: string[] = [];
  if (flag !== "true") problems.push('WATTR_TESTER_MODE must be "true" or "false"');
  // NODE_ENV=test trusts a plain header for who is signed in; development admits any account.
  if (env.NODE_ENV !== "production") problems.push("NODE_ENV must be production");
  const issuer = env.ACCESS_TEAM_DOMAIN?.trim().replace(/\/+$/, "") ?? "";
  if (!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer)) {
    problems.push("ACCESS_TEAM_DOMAIN must look like https://your-team.cloudflareaccess.com");
  }
  const audience = env.ACCESS_AUD?.trim() ?? "";
  if (!/^[0-9a-f]{64}$/.test(audience)) problems.push("ACCESS_AUD must be the application's 64-character audience tag");
  const resetSecret = env.RESET_SECRET ?? "";
  if (resetSecret.length < 32) problems.push("RESET_SECRET must be at least 32 characters");
  // The nightly rebuild holds a session lock, which a shared pooler does not keep.
  if (!env.DATABASE_URL) problems.push("DATABASE_URL is required");
  else if (/-pooler\./.test(env.DATABASE_URL)) problems.push("DATABASE_URL must be the direct address, without -pooler");
  if (!env.MESSAGE_ENCRYPTION_KEY) problems.push("MESSAGE_ENCRYPTION_KEY is required");
  if ((env.SESSION_SECRET ?? "").length < 32) problems.push("SESSION_SECRET must be at least 32 characters");
  for (const name of FORBIDDEN_SETTINGS) if (env[name]) problems.push(`${name} must not be set`);
  if (problems.length) throw new Error(`Tester mode will not start:\n- ${problems.join("\n- ")}`);
  return { issuer, audience, resetSecret };
}

type AccessClaims = { sub: string; email: string; exp: number };

const CLOCK_SKEW_S = 30;
const KEYS_FRESH_MS = 60 * 60 * 1000;
const KEYS_RETRY_MS = 30 * 1000;

function decodeJson(part: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Checks Cloudflare Access tokens against the team's published signing keys. */
export function createAccessVerifier(
  config: Pick<TesterConfig, "issuer" | "audience">,
  options: { fetchKeys?: () => Promise<unknown>; now?: () => number } = {},
) {
  const now = options.now ?? Date.now;
  const fetchKeys = options.fetchKeys ?? (async () => {
    const response = await fetch(`${config.issuer}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error(`Access signing keys answered ${response.status}`);
    return response.json();
  });
  let keys = new Map<string, KeyObject>();
  let fetchedAt = -Infinity;
  let attemptedAt = -Infinity;
  let pending: Promise<void> | undefined;

  const refresh = () => pending ??= (async () => {
    attemptedAt = now();
    try {
      const body = await fetchKeys() as { keys?: Array<JsonWebKey & { kid?: string }> };
      const next = new Map<string, KeyObject>();
      for (const jwk of body.keys ?? []) {
        if (jwk.kid && jwk.kty === "RSA") next.set(jwk.kid, createPublicKey({ key: jwk, format: "jwk" }));
      }
      if (!next.size) throw new Error("Access published no signing keys");
      keys = next;
      fetchedAt = now();
    } finally {
      pending = undefined;
    }
  })();

  /** Undefined for any token that is missing, forged, expired or meant for another application. */
  return async (token: string | undefined): Promise<AccessClaims | undefined> => {
    if (!token || token.length > 8_192) return undefined;
    const parts = token.split(".");
    if (parts.length !== 3) return undefined;
    const header = decodeJson(parts[0]);
    const claims = decodeJson(parts[1]);
    // Only the algorithm Access uses, whatever the token itself asks for.
    if (!header || !claims || header.alg !== "RS256" || typeof header.kid !== "string") return undefined;
    // An unknown key may be a new one, but a stream of made-up ones must not hammer Cloudflare.
    const stale = now() - fetchedAt >= KEYS_FRESH_MS;
    if ((stale || !keys.has(header.kid)) && (pending || now() - attemptedAt > KEYS_RETRY_MS)) {
      try {
        await refresh();
      } catch (error) {
        console.error("Could not refresh the Access signing keys.", error);
      }
    }
    // A failed or throttled refresh must not let an expired key cache authorize requests.
    // A successful refresh sets fetchedAt and replaces the complete trusted key set.
    if (now() - fetchedAt >= KEYS_FRESH_MS) return undefined;
    const key = keys.get(header.kid);
    if (!key || !verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], "base64url"))) return undefined;
    const time = now() / 1000;
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== config.issuer || !audiences.includes(config.audience)) return undefined;
    if (typeof claims.exp !== "number" || claims.exp <= time) return undefined;
    if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf > time + CLOCK_SKEW_S)) return undefined;
    // Service tokens carry no person, and this app is only for invited people.
    if (typeof claims.sub !== "string" || !claims.sub || typeof claims.email !== "string" || !claims.email.includes("@")) return undefined;
    return { sub: claims.sub, email: claims.email.toLowerCase(), exp: claims.exp };
  };
}

/** The email itself is never stored: an unreadable id, and a name for teammates to see. */
export function identityFromClaims(claims: Pick<AccessClaims, "email">): TesterIdentity {
  const local = claims.email.split("@")[0].split("+")[0];
  const name = local.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ").slice(0, 60);
  return {
    userId: `tester-${createHash("sha256").update(claims.email).digest("hex").slice(0, 24)}`,
    displayName: name || "Tester",
  };
}

export function secretMatches(given: string | undefined, expected: string) {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return Boolean(given) && timingSafeEqual(digest(given!), digest(expected));
}

const identities = new WeakMap<Request, TesterIdentity>();
/** Who the gate verified on this request. Nothing in the request itself can set it. */
export const testerIdentity = (req: Request) => identities.get(req);

/** The first middleware on the server, so no page, asset or route answers before it. */
export function testerGate(verifyToken: ReturnType<typeof createAccessVerifier>) {
  return async (req: Request, res: Response, next: NextFunction) => {
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "same-origin");
    const claims = await verifyToken(req.header("cf-access-jwt-assertion"));
    if (!claims) {
      res.setHeader("Cache-Control", "no-store");
      return void res.status(401).json({ error: "Sign in through the invited link" });
    }
    identities.set(req, identityFromClaims(claims));
    if (req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store");
    next();
  };
}

const UPLOAD_ROUTES = /^\/api\/facilities\/[^/]+\/imports(?:\/|$)/i;
const DATASET_ROUTE = /^\/api\/facilities\/[^/]+\/replay\/datasets\/?$/i;

/** Closes the routes that collect analytics, keep uploads or connect other services. */
export function testerRestrictions(req: Request, res: Response, next: NextFunction) {
  const off = (what: string) => void res.status(403).json({ error: `${what} turned off in this sample-data environment` });
  const path = req.path.toLowerCase();
  if (path.startsWith("/api/learning")) return off("Usage tracking and feedback are");
  if (path.startsWith("/api/integrations/")) return off("Chat connections are");
  if (UPLOAD_ROUTES.test(path) && req.method !== "GET" && req.method !== "HEAD") return off("File uploads are");
  // The replay page also stores uploaded CSV files; its built-in sample dataset stays available.
  if (DATASET_ROUTE.test(path) && req.method === "POST" && req.body?.source !== "SYNTHETIC_DEMO") return off("File uploads are");
  next();
}

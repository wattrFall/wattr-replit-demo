/**
 * The Wattr chat bot for Slack and Microsoft Teams.
 *
 * Two kinds of route live here:
 *  - Signed webhooks (Slack slash command, Teams outgoing webhook). These carry
 *    no Wattr session, so they are registered before the authenticated /api
 *    middleware and accepted only with a valid platform signature.
 *  - Signed-in routes: a preview that runs the same commands as the caller,
 *    one-time link codes, and integration status.
 *
 * The bot only reads. A chat account acts as the Wattr user it is linked to,
 * and that user's facility grants are checked again on every message.
 */
import type { Request, RequestHandler, Response } from "express";
import type pg from "pg";
import { createHash, createHmac, randomInt, timingSafeEqual } from "node:crypto";
import {
  actionsMessage,
  handoverMessage,
  helpMessage,
  parseChatCommand,
  textMessage,
  ticketsMessage,
  toPlainText,
  toSlackResponse,
  toTeamsReply,
  unknownCommandMessage,
  type ChatCommand,
  type ChatMessage,
  type ChatPlatform,
} from "../src/lib/handover/chat";
import { actionPath, ticketPath } from "../src/lib/handover/handover";
import { dueText, STATUS_LABELS } from "../src/lib/tickets/tickets";
import { actionsOwnedBy, currentHandoverContents, listActions, listHandovers } from "./handover-data";
import { dbNow, listTickets, toSummary } from "./ticket-data";

export const SLACK_COMMAND_PATH = "/api/integrations/slack/commands";
export const TEAMS_MESSAGE_PATH = "/api/integrations/teams/messages";
export const CHAT_WEBHOOK_PATHS = [SLACK_COMMAND_PATH, TEAMS_MESSAGE_PATH];

const SLACK_MAX_SKEW_S = 300;
const LINK_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const LINK_CODE_TTL_MS = 10 * 60_000;

type ChatRequest = Request & { userId?: string };
type Identity = { platform: ChatPlatform; workspaceId: string; externalUserId: string };
type AppLike = {
  get: (path: string, ...handlers: RequestHandler[]) => unknown;
  post: (path: string, ...handlers: RequestHandler[]) => unknown;
};

export type ChatRouteDependencies = {
  app: AppLike;
  pool: pg.Pool;
  organizationId: string;
};

/** Slack request signing, version 0: HMAC-SHA256 of "v0:{timestamp}:{body}". */
export function verifySlackSignature(input: {
  rawBody: Buffer;
  timestamp: string | undefined;
  signature: string | undefined;
  signingSecret: string;
  nowS?: number;
}) {
  const { rawBody, timestamp, signature, signingSecret } = input;
  if (!timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  const nowS = input.nowS ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowS - Number(timestamp)) > SLACK_MAX_SKEW_S) return false;
  const expected = "v0=" + createHmac("sha256", signingSecret)
    .update(`v0:${timestamp}:`).update(rawBody).digest("hex");
  return safeEqual(expected, signature);
}

/** Teams outgoing webhook: "HMAC " + base64 HMAC-SHA256 of the body, keyed by the base64 security token. */
export function verifyTeamsSignature(input: { rawBody: Buffer; authorization: string | undefined; securityToken: string }) {
  const header = input.authorization ?? "";
  if (!header.startsWith("HMAC ")) return false;
  let key: Buffer;
  try {
    key = Buffer.from(input.securityToken, "base64");
  } catch {
    return false;
  }
  if (!key.length) return false;
  const expected = createHmac("sha256", key).update(input.rawBody).digest("base64");
  return safeEqual(expected, header.slice(5).trim());
}

function safeEqual(expected: string, actual: string) {
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const hashLinkCode = (code: string) => createHash("sha256").update(code.toUpperCase()).digest("hex");

export function generateLinkCode() {
  let code = "";
  for (let index = 0; index < 8; index += 1) code += LINK_CODE_ALPHABET[randomInt(LINK_CODE_ALPHABET.length)];
  return code;
}

/** Links in bot replies must be absolute. Prefer the configured public address. */
function baseUrlFor(req: Request) {
  const configured = process.env.PUBLIC_APP_URL?.trim().replace(/\/+$/, "");
  if (configured) return configured;
  const forwarded = String(req.header("x-forwarded-proto") ?? "").split(",")[0].trim();
  const protocol = forwarded === "https" || forwarded === "http" ? forwarded : req.protocol;
  return `${protocol}://${req.get("host") ?? "localhost"}`;
}

async function authorizedFacilities(deps: ChatRouteDependencies, userId: string) {
  const result = await deps.pool.query(
    `SELECT f.id, f.name
     FROM facilities f
     JOIN facility_permissions p ON p.facility_id = f.id
     JOIN memberships m ON m.user_id = p.user_id AND m.organization_id = f.organization_id
     WHERE p.user_id = $1 AND p.can_view = true AND f.organization_id = $2
     ORDER BY f.name, f.id`,
    [userId, deps.organizationId],
  );
  return result.rows as Array<{ id: string; name: string }>;
}

async function linkedUser(deps: ChatRouteDependencies, identity: Identity) {
  const result = await deps.pool.query(
    `SELECT c.user_id FROM chat_identities c
     JOIN memberships m ON m.user_id = c.user_id AND m.organization_id = $4
     WHERE c.platform = $1 AND c.workspace_id = $2 AND c.external_user_id = $3`,
    [identity.platform, identity.workspaceId, identity.externalUserId, deps.organizationId],
  );
  return result.rows[0]?.user_id as string | undefined;
}

async function linkAccount(deps: ChatRouteDependencies, identity: Identity, code: string): Promise<ChatMessage> {
  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    const claimed = await client.query(
      `UPDATE chat_link_codes SET used_at = now()
       WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()
       RETURNING user_id`,
      [hashLinkCode(code)],
    );
    const userId = claimed.rows[0]?.user_id as string | undefined;
    if (!userId) {
      await client.query("ROLLBACK");
      return textMessage("That link code did not work", "Codes work once and expire after ten minutes. Get a new one on the Shift handover page in Wattr.");
    }
    await client.query(
      `INSERT INTO chat_identities (platform, workspace_id, external_user_id, user_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (platform, workspace_id, external_user_id)
       DO UPDATE SET user_id = EXCLUDED.user_id, linked_at = now()`,
      [identity.platform, identity.workspaceId, identity.externalUserId, userId],
    );
    await client.query("COMMIT");
    return textMessage("Linked to Wattr", "This chat account now answers with your Wattr access. Try: handover");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Runs one read-only command as a Wattr user. */
export async function runChatCommand(
  deps: ChatRouteDependencies,
  input: { userId: string | undefined; command: ChatCommand; baseUrl: string },
): Promise<ChatMessage> {
  const { command, baseUrl, userId } = input;
  if (command.name === "help") return helpMessage();
  if (command.name === "unknown") return unknownCommandMessage(command.input);
  if (command.name === "link") return textMessage("Already signed in", "This preview runs as your Wattr account, so there is nothing to link.");
  if (!userId) {
    return textMessage(
      "Link your chat account first",
      "Open Shift handover in Wattr, choose Link a chat account, then send: link CODE",
      { label: "Open Wattr", href: `${baseUrl}/portfolio` },
    );
  }
  const facilities = await authorizedFacilities(deps, userId);
  if (command.name === "mine") {
    const names = new Map(facilities.map((facility) => [facility.id, facility.name]));
    const owned = await actionsOwnedBy(deps.pool, userId, facilities.map((facility) => facility.id));
    return actionsMessage({
      title: "Your open actions",
      actions: owned.map((action) => ({
        title: action.title,
        priority: action.priority,
        owner: action.owner_name,
        facilityName: names.get(action.facility_id),
        path: actionPath(action.facility_id, action.id),
      })),
      baseUrl,
      buttonPath: facilities[0] ? `/facilities/${facilities[0].id}/handover` : "/portfolio",
    });
  }
  // Unknown and unauthorized facilities read the same, as elsewhere in Wattr.
  const facility = command.facility ? facilities.find((item) => item.id === command.facility) : facilities[0];
  if (!facility) {
    return textMessage(
      "Facility unavailable",
      command.facility ? `${command.facility} is not a facility your Wattr account can view.` : "Your Wattr account cannot view any facility yet.",
    );
  }
  if (command.name === "tickets") {
    const [rows, now] = await Promise.all([listTickets(deps.pool, facility.id, { openOnly: true }), dbNow(deps.pool)]);
    return ticketsMessage({
      title: `${facility.name} open tickets`,
      tickets: rows.map((row) => toSummary(row, now)).map((ticket) => ({
        label: ticket.label,
        title: ticket.title,
        status: STATUS_LABELS[ticket.status],
        owner: ticket.owner?.name ?? null,
        dueText: dueText(ticket.dueAt, now),
        urgent: ticket.dueState === "OVERDUE" || ticket.dueState === "DUE_SOON",
        path: ticketPath(facility.id, ticket.id),
      })),
      baseUrl,
      buttonPath: `/facilities/${facility.id}/tickets`,
    });
  }
  if (command.name === "actions") {
    const open = await listActions(deps.pool, facility.id, "OPEN");
    return actionsMessage({
      title: `${facility.name} open actions`,
      actions: open.map((action) => ({
        title: action.title, priority: action.priority, owner: action.owner_name, path: actionPath(facility.id, action.id),
      })),
      baseUrl,
      buttonPath: `/facilities/${facility.id}/handover`,
    });
  }
  const [contents, handovers] = await Promise.all([
    currentHandoverContents(deps.pool, facility.id),
    listHandovers(deps.pool, facility.id, 1),
  ]);
  const last = handovers[0];
  return handoverMessage({
    facilityName: facility.name,
    contents,
    baseUrl,
    lastHandover: last ? {
      shiftLabel: last.shift_label,
      authorName: last.author_name,
      issuedAt: last.issued_at,
      acknowledgedBy: last.acknowledged_by_name,
      acknowledgedAt: last.acknowledged_at,
    } : null,
  });
}

async function respondToIdentity(deps: ChatRouteDependencies, identity: Identity, text: string, baseUrl: string) {
  const command = parseChatCommand(text);
  if (command.name === "link") return linkAccount(deps, identity, command.code);
  return runChatCommand(deps, { userId: await linkedUser(deps, identity), command, baseUrl });
}

const rawBody = (req: Request) => Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
const boundedId = (value: unknown) => typeof value === "string" && value.length >= 1 && value.length <= 128 ? value : undefined;

/** Public, signature-verified webhooks. Register before the /api session middleware. */
export function registerChatWebhookRoutes(deps: ChatRouteDependencies) {
  const { app } = deps;

  app.post(SLACK_COMMAND_PATH, async (req: Request, res: Response) => {
    const signingSecret = process.env.SLACK_SIGNING_SECRET;
    if (!signingSecret) return res.status(503).json({ error: "Slack is not configured for this Wattr environment" });
    const body = rawBody(req);
    if (!verifySlackSignature({
      rawBody: body,
      timestamp: req.header("x-slack-request-timestamp"),
      signature: req.header("x-slack-signature"),
      signingSecret,
    })) return res.status(401).json({ error: "Invalid Slack signature" });
    const form = new URLSearchParams(body.toString("utf8"));
    if (form.get("ssl_check") === "1") return res.status(200).end();
    const workspaceId = boundedId(form.get("team_id"));
    const externalUserId = boundedId(form.get("user_id"));
    if (!workspaceId || !externalUserId) return res.status(400).json({ error: "Slack command is missing its team or user" });
    const message = await respondToIdentity(
      deps,
      { platform: "SLACK", workspaceId, externalUserId },
      form.get("text") ?? "",
      baseUrlFor(req),
    );
    res.json(toSlackResponse(message));
  });

  app.post(TEAMS_MESSAGE_PATH, async (req: Request, res: Response) => {
    const securityToken = process.env.TEAMS_OUTGOING_WEBHOOK_SECRET;
    if (!securityToken) return res.status(503).json({ error: "Microsoft Teams is not configured for this Wattr environment" });
    const body = rawBody(req);
    if (!verifyTeamsSignature({ rawBody: body, authorization: req.header("authorization"), securityToken })) {
      return res.status(401).json({ error: "Invalid Teams signature" });
    }
    let activity: Record<string, any>;
    try {
      activity = JSON.parse(body.toString("utf8"));
    } catch {
      return res.status(400).json({ error: "Teams message is not JSON" });
    }
    const workspaceId = boundedId(activity?.channelData?.tenant?.id ?? activity?.conversation?.tenantId);
    const externalUserId = boundedId(activity?.from?.aadObjectId ?? activity?.from?.id);
    if (!workspaceId || !externalUserId) return res.status(400).json({ error: "Teams message is missing its tenant or sender" });
    const message = await respondToIdentity(
      deps,
      { platform: "TEAMS", workspaceId, externalUserId },
      typeof activity.text === "string" ? activity.text : "",
      baseUrlFor(req),
    );
    res.json(toTeamsReply(message));
  });
}

/** Signed-in routes: preview, link codes and status. Register after the /api session middleware. */
export function registerChatAppRoutes(deps: ChatRouteDependencies & { requireAuth: RequestHandler }) {
  const { app, pool, requireAuth } = deps;

  app.get("/api/integrations/chat/status", requireAuth, async (req: ChatRequest, res: Response) => {
    const linked = await pool.query(
      "SELECT platform, linked_at FROM chat_identities WHERE user_id = $1 ORDER BY linked_at DESC",
      [req.userId],
    );
    res.json({
      slackConfigured: Boolean(process.env.SLACK_SIGNING_SECRET),
      teamsConfigured: Boolean(process.env.TEAMS_OUTGOING_WEBHOOK_SECRET),
      endpoints: { slack: SLACK_COMMAND_PATH, teams: TEAMS_MESSAGE_PATH },
      linkedAccounts: linked.rows.map((row) => ({ platform: row.platform, linkedAt: new Date(row.linked_at).toISOString() })),
    });
  });

  app.post("/api/integrations/chat/link-codes", requireAuth, async (req: ChatRequest, res: Response) => {
    const recent = await pool.query(
      "SELECT count(*)::int AS count FROM chat_link_codes WHERE user_id = $1 AND created_at > now() - interval '10 minutes'",
      [req.userId],
    );
    if (recent.rows[0].count >= 5) return res.status(429).json({ error: "Too many link codes. Wait a few minutes and try again." });
    const code = generateLinkCode();
    const expiresAt = new Date(Date.now() + LINK_CODE_TTL_MS);
    await pool.query("DELETE FROM chat_link_codes WHERE expires_at < now() - interval '1 day'");
    await pool.query(
      "INSERT INTO chat_link_codes (code_hash, user_id, expires_at) VALUES ($1, $2, $3)",
      [hashLinkCode(code), req.userId, expiresAt.toISOString()],
    );
    res.status(201).json({ code, expiresAt: expiresAt.toISOString(), command: `link ${code}` });
  });

  app.post("/api/integrations/chat/preview", requireAuth, async (req: ChatRequest, res: Response) => {
    const text = typeof req.body?.text === "string" ? req.body.text : "";
    if (text.length > 200) return res.status(400).json({ error: "Keep the command to 200 characters" });
    const message = await runChatCommand(deps, { userId: req.userId, command: parseChatCommand(text), baseUrl: baseUrlFor(req) });
    res.json({ message, slack: toSlackResponse(message), teams: toTeamsReply(message), plain: toPlainText(message) });
  });
}

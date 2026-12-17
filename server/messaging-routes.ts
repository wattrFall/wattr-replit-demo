/**
 * Messaging: facility channel, record threads, direct messages, groups, and
 * guests invited into one conversation at a time.
 *
 * Access is decided per conversation, on every request:
 *  - Staff with a view grant on the facility reach its channel and its record
 *    threads. Direct and group conversations also need an active membership.
 *  - A guest reaches only the conversations they were invited into, until an
 *    operator or engineer removes them. Guests have no organization
 *    membership, so these routes are registered before the staff-only /api
 *    middleware and check access themselves.
 * Anything a caller cannot reach answers 404, the same as something that does
 * not exist. Bodies are stored encrypted (see message-crypto.ts), and changes
 * to who can read what are written to an append-only audit table.
 */
import type { Request, RequestHandler, Response } from "express";
import type pg from "pg";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Capability } from "../src/lib/security/rolePolicy";
import { decryptMessage, encryptMessage, messageKey, MessagingUnavailableError } from "./message-crypto";
import { facilityPeople, personName } from "./handover-data";

type MessagingRequest = Request & { userId?: string };
type FacilityPermission = { organization_id: string; role: string };

export type MessagingRouteDependencies = {
  app: {
    get: (path: string, ...handlers: RequestHandler[]) => unknown;
    post: (path: string, ...handlers: RequestHandler[]) => unknown;
  };
  pool: pg.Pool;
  requireAuth: RequestHandler;
  organizationId: string;
  facilityPermission: (userId: string, facilityId: string, capability?: Capability) => Promise<FacilityPermission | undefined>;
};

export type ConversationKind = "CHANNEL" | "RECORD" | "DIRECT" | "GROUP";
export type RecordKind = "INCIDENT" | "ACTION" | "HANDOVER" | "TICKET";
type ConversationRow = {
  id: string; facility_id: string; facility_name: string; kind: ConversationKind; title: string | null;
  record_kind: RecordKind | null; record_id: string | null;
  created_at: string; last_message_at: string | null;
};
type MemberRow = { member_kind: "STAFF" | "GUEST"; removed_at: string | null; display_label: string | null };
export type Access = { conversation: ConversationRow; as: "STAFF" | "GUEST"; canManage: boolean };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FACILITY_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_BODY = 4000;
const MAX_GROUP_MEMBERS = 20;
const INVITE_TTL_HOURS = 72;
const MESSAGES_PER_MINUTE = 30;

export const hashInviteToken = (token: string) => createHash("sha256").update(token).digest("hex");

export class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export const notFound = () => new RequestError(404, "Conversation not found");

const iso = (value: unknown) => value === null || value === undefined ? null : new Date(value as string).toISOString();

function baseUrlFor(req: Request) {
  const configured = process.env.PUBLIC_APP_URL?.trim().replace(/\/+$/, "");
  if (configured) return configured;
  return `${req.protocol}://${req.get("host") ?? "localhost"}`;
}

export function registerMessagingRoutes(deps: MessagingRouteDependencies) {
  const { app, pool, requireAuth } = deps;

  /** Catches the errors every handler shares. */
  const route = (handler: (req: MessagingRequest, res: Response) => Promise<unknown>): RequestHandler =>
    async (req, res, next) => {
      try {
        await handler(req as MessagingRequest, res);
      } catch (error) {
        if (error instanceof RequestError) return void res.status(error.status).json({ error: error.message });
        if (error instanceof MessagingUnavailableError) return void res.status(503).json({ error: "Messaging is not configured for this Wattr environment" });
        next(error);
      }
    };

  const staffView = (userId: string, facilityId: string) => deps.facilityPermission(userId, facilityId, "view");
  const canWrite = async (userId: string, facilityId: string) =>
    Boolean(await deps.facilityPermission(userId, facilityId, "operate") || await deps.facilityPermission(userId, facilityId, "engineer"));

  async function ensureUser(userId: string) {
    await pool.query("INSERT INTO users (id, display_name) VALUES ($1, 'Wattr User') ON CONFLICT (id) DO NOTHING", [userId]);
  }

  async function audit(db: pg.Pool | pg.PoolClient, entry: {
    facilityId: string; conversationId: string | null; actor: string; action: string; target?: string | null; detail?: Record<string, unknown>;
  }) {
    await db.query(
      `INSERT INTO messaging_audit_records (facility_id, conversation_id, actor_user_id, action, target_user_id, detail)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [entry.facilityId, entry.conversationId, entry.actor, entry.action, entry.target ?? null, JSON.stringify(entry.detail ?? {})],
    );
  }

  async function loadConversation(conversationId: string) {
    if (!UUID.test(conversationId)) return undefined;
    const result = await pool.query(
      `SELECT c.id, c.facility_id, f.name AS facility_name, c.kind, c.title, c.record_kind, c.record_id,
              c.created_at, c.last_message_at
       FROM conversations c JOIN facilities f ON f.id = c.facility_id
       WHERE c.id = $1 AND f.organization_id = $2`,
      [conversationId, deps.organizationId],
    );
    return result.rows[0] as ConversationRow | undefined;
  }

  async function membership(conversationId: string, userId: string) {
    const result = await pool.query(
      "SELECT member_kind, removed_at, display_label FROM conversation_members WHERE conversation_id = $1 AND user_id = $2",
      [conversationId, userId],
    );
    return result.rows[0] as MemberRow | undefined;
  }

  async function access(userId: string, conversationId: string): Promise<Access> {
    const conversation = await loadConversation(conversationId);
    if (!conversation) throw notFound();
    const [staff, member] = await Promise.all([staffView(userId, conversation.facility_id), membership(conversation.id, userId)]);
    const active = member && !member.removed_at;
    if (staff) {
      if ((conversation.kind === "DIRECT" || conversation.kind === "GROUP") && !active) throw notFound();
      return {
        conversation,
        as: "STAFF",
        canManage: conversation.kind !== "DIRECT" && await canWrite(userId, conversation.facility_id),
      };
    }
    if (active && member.member_kind === "GUEST") return { conversation, as: "GUEST", canManage: false };
    throw notFound();
  }

  async function requireStaff(userId: string, facilityId: string) {
    if (!FACILITY_ID.test(facilityId)) throw new RequestError(404, "Facility unavailable");
    const permission = await staffView(userId, facilityId);
    if (!permission) throw new RequestError(404, "Facility unavailable");
    return permission;
  }

  /** The facility channel exists from first use. */
  async function ensureChannel(facilityId: string) {
    await pool.query(
      `INSERT INTO conversations (id, facility_id, kind, title)
       SELECT $1, f.id, 'CHANNEL', f.name || ' team' FROM facilities f WHERE f.id = $2
       ON CONFLICT (facility_id) WHERE kind = 'CHANNEL' DO NOTHING`,
      [randomUUID(), facilityId],
    );
  }

  /** Conversation list rows, with the caller's unread count and the latest message. */
  async function summaries(userId: string, where: string, params: unknown[]) {
    const result = await pool.query(
      `SELECT c.id, c.facility_id, f.name AS facility_name, c.kind, c.title, c.record_kind, c.record_id,
              c.created_at, c.last_message_at,
              (SELECT COALESCE(om.display_label, ${personName("ou")}) FROM conversation_members om
                 JOIN users ou ON ou.id = om.user_id
                 WHERE om.conversation_id = c.id AND om.user_id <> $1 AND om.removed_at IS NULL
                 ORDER BY om.added_at LIMIT 1) AS other_name,
              (SELECT count(*)::int FROM messages x
                 WHERE x.conversation_id = c.id AND x.author_user_id <> $1
                   AND x.created_at > COALESCE(m.last_read_at, '-infinity'::timestamptz)) AS unread,
              (SELECT count(*)::int FROM conversation_members g
                 WHERE g.conversation_id = c.id AND g.member_kind = 'GUEST' AND g.removed_at IS NULL) AS guests,
              last.id AS last_id, last.body_ciphertext, last.body_iv, last.body_tag, last.key_id,
              COALESCE(lm.display_label, ${personName("lu")}) AS last_author
       FROM conversations c
       JOIN facilities f ON f.id = c.facility_id
       LEFT JOIN conversation_members m ON m.conversation_id = c.id AND m.user_id = $1
       LEFT JOIN LATERAL (
         SELECT * FROM messages x WHERE x.conversation_id = c.id ORDER BY x.created_at DESC, x.id DESC LIMIT 1
       ) last ON true
       LEFT JOIN users lu ON lu.id = last.author_user_id
       LEFT JOIN conversation_members lm ON lm.conversation_id = c.id AND lm.user_id = last.author_user_id
       WHERE ${where}
       ORDER BY (c.kind = 'CHANNEL') DESC, COALESCE(c.last_message_at, c.created_at) DESC
       LIMIT 200`,
      [userId, ...params],
    );
    return result.rows.map((row) => {
      const preview = row.last_id ? decryptMessage(row, { messageId: row.last_id, conversationId: row.id }) : null;
      return {
        id: row.id as string,
        facilityId: row.facility_id as string,
        facilityName: row.facility_name as string,
        kind: row.kind as ConversationKind,
        title: (row.kind === "DIRECT" ? row.other_name : row.title) ?? "Conversation",
        recordKind: row.record_kind,
        recordId: row.record_id,
        unread: row.unread as number,
        guests: row.guests as number,
        lastMessageAt: iso(row.last_message_at),
        lastMessage: row.last_id ? { author: row.last_author as string, preview: preview === null ? "Message unavailable" : preview.slice(0, 140) } : null,
      };
    });
  }

  async function members(conversationId: string) {
    const result = await pool.query(
      `SELECT m.user_id, m.member_kind, COALESCE(m.display_label, ${personName("u")}) AS name, m.added_at
       FROM conversation_members m JOIN users u ON u.id = m.user_id
       WHERE m.conversation_id = $1 AND m.removed_at IS NULL
       ORDER BY (m.member_kind = 'GUEST'), name`,
      [conversationId],
    );
    return result.rows.map((row) => ({ userId: row.user_id as string, kind: row.member_kind as "STAFF" | "GUEST", name: row.name as string }));
  }

  async function messagesFor(conversationId: string, after: string | null) {
    const result = await pool.query(
      `SELECT * FROM (
         SELECT x.id, x.author_user_id, x.body_ciphertext, x.body_iv, x.body_tag, x.key_id, x.created_at,
                COALESCE(m.display_label, ${personName("u")}) AS author_name, COALESCE(m.member_kind, 'STAFF') AS author_kind
         FROM messages x
         JOIN users u ON u.id = x.author_user_id
         LEFT JOIN conversation_members m ON m.conversation_id = x.conversation_id AND m.user_id = x.author_user_id
         WHERE x.conversation_id = $1 AND ($2::timestamptz IS NULL OR x.created_at > $2::timestamptz - interval '1 millisecond')
         ORDER BY x.created_at DESC, x.id DESC
         LIMIT 200
       ) recent ORDER BY created_at, id`,
      [conversationId, after],
    );
    return result.rows.map((row) => {
      const body = decryptMessage(row, { messageId: row.id, conversationId });
      return {
        id: row.id as string,
        authorId: row.author_user_id as string,
        authorName: row.author_name as string,
        authorKind: row.author_kind as "STAFF" | "GUEST",
        body,
        unreadable: body === null,
        createdAt: iso(row.created_at)!,
      };
    });
  }

  async function markRead(access: Access, userId: string) {
    if (access.as === "STAFF" && (access.conversation.kind === "CHANNEL" || access.conversation.kind === "RECORD")) {
      await pool.query(
        `INSERT INTO conversation_members (conversation_id, user_id, member_kind, last_read_at)
         VALUES ($1, $2, 'STAFF', now())
         ON CONFLICT (conversation_id, user_id) DO UPDATE SET last_read_at = now()
         WHERE conversation_members.removed_at IS NULL`,
        [access.conversation.id, userId],
      );
    } else {
      await pool.query(
        "UPDATE conversation_members SET last_read_at = now() WHERE conversation_id = $1 AND user_id = $2 AND removed_at IS NULL",
        [access.conversation.id, userId],
      );
    }
  }

  // ------------------------------------------------------------------ routes

  app.get("/api/messages/me", requireAuth, route(async (req, res) => {
    const userId = req.userId!;
    const staff = await pool.query("SELECT 1 FROM memberships WHERE user_id = $1 AND organization_id = $2", [userId, deps.organizationId]);
    if (staff.rowCount) return res.json({ kind: "STAFF", userId });
    const guest = await pool.query(
      `SELECT m.display_label FROM conversation_members m
       WHERE m.user_id = $1 AND m.member_kind = 'GUEST' AND m.removed_at IS NULL
       ORDER BY m.added_at DESC LIMIT 1`,
      [userId],
    );
    if (!guest.rowCount) throw new RequestError(403, "You have not been invited to any Wattr conversation");
    res.json({ kind: "GUEST", userId, name: guest.rows[0].display_label });
  }));

  app.get("/api/messages/facilities/:facilityId/conversations", requireAuth, route(async (req, res) => {
    const facilityId = String(req.params.facilityId);
    await requireStaff(req.userId!, facilityId);
    messageKey();
    await ensureChannel(facilityId);
    res.json(await summaries(
      req.userId!,
      `c.facility_id = $2 AND (
         c.kind = 'CHANNEL'
         OR (c.kind = 'RECORD' AND c.last_message_at IS NOT NULL)
         OR (c.kind IN ('DIRECT','GROUP') AND m.user_id IS NOT NULL AND m.removed_at IS NULL)
       )`,
      [facilityId],
    ));
  }));

  /** A guest's conversations, across every facility that invited them. */
  app.get("/api/messages/guest/conversations", requireAuth, route(async (req, res) => {
    messageKey();
    res.json(await summaries(
      req.userId!,
      "m.member_kind = 'GUEST' AND m.removed_at IS NULL AND f.organization_id = $2",
      [deps.organizationId],
    ));
  }));

  app.get("/api/messages/facilities/:facilityId/people", requireAuth, route(async (req, res) => {
    const facilityId = String(req.params.facilityId);
    const permission = await requireStaff(req.userId!, facilityId);
    res.json((await facilityPeople(pool, facilityId, permission.organization_id)).filter((person) => person.id !== req.userId));
  }));

  app.post("/api/messages/facilities/:facilityId/conversations", requireAuth, route(async (req, res) => {
    const userId = req.userId!;
    const facilityId = String(req.params.facilityId);
    await requireStaff(userId, facilityId);
    const raw = Array.isArray(req.body?.memberIds) ? req.body.memberIds : [];
    const memberIds = [...new Set(raw.filter((id: unknown): id is string => typeof id === "string" && id !== userId))] as string[];
    if (!memberIds.length) throw new RequestError(400, "Choose at least one person");
    if (memberIds.length > MAX_GROUP_MEMBERS) throw new RequestError(400, `A group can have up to ${MAX_GROUP_MEMBERS} other people`);
    for (const memberId of memberIds) {
      if (!await staffView(memberId, facilityId)) throw new RequestError(400, "Everyone in the conversation needs access to this facility");
    }
    const title = typeof req.body?.title === "string" ? req.body.title.trim().slice(0, 121) : "";
    if (title.length > 120) throw new RequestError(400, "Keep the name to 120 characters");

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      let id: string;
      let created = false;
      if (memberIds.length === 1) {
        const directKey = [userId, memberIds[0]].sort().join("|");
        const inserted = await client.query(
          `INSERT INTO conversations (id, facility_id, kind, direct_key, created_by)
           VALUES ($1, $2, 'DIRECT', $3, $4)
           ON CONFLICT (facility_id, direct_key) WHERE kind = 'DIRECT' DO NOTHING
           RETURNING id`,
          [randomUUID(), facilityId, directKey, userId],
        );
        created = Boolean(inserted.rowCount);
        id = inserted.rows[0]?.id ?? (await client.query(
          "SELECT id FROM conversations WHERE facility_id = $1 AND kind = 'DIRECT' AND direct_key = $2",
          [facilityId, directKey],
        )).rows[0].id;
      } else {
        id = randomUUID();
        created = true;
        const names = await client.query(
          `SELECT string_agg(${personName("u")}, ', ' ORDER BY u.id) AS names FROM users u WHERE u.id = ANY($1::text[])`,
          [memberIds],
        );
        await client.query(
          "INSERT INTO conversations (id, facility_id, kind, title, created_by) VALUES ($1, $2, 'GROUP', $3, $4)",
          [id, facilityId, (title || names.rows[0].names || "Group").slice(0, 120), userId],
        );
      }
      if (created) {
        for (const memberId of [userId, ...memberIds]) {
          await client.query(
            `INSERT INTO conversation_members (conversation_id, user_id, member_kind, added_by)
             VALUES ($1, $2, 'STAFF', $3) ON CONFLICT DO NOTHING`,
            [id, memberId, userId],
          );
        }
        await audit(client, { facilityId, conversationId: id, actor: userId, action: "CONVERSATION_CREATED", detail: { members: memberIds.length + 1 } });
      }
      await client.query("COMMIT");
      res.status(created ? 201 : 200).json({ id });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }));

  const RECORD_SOURCES: Record<RecordKind, { sql: string; uuid: boolean }> = {
    INCIDENT: { sql: "SELECT id || ' · ' || title AS title FROM incidents WHERE id = $1 AND facility_id = $2", uuid: false },
    ACTION: { sql: "SELECT 'Action · ' || title AS title FROM open_actions WHERE id = $1::uuid AND facility_id = $2", uuid: true },
    HANDOVER: { sql: "SELECT shift_label || ' handover · ' || to_char(issued_at, 'DD Mon HH24:MI') AS title FROM shift_handovers WHERE id = $1::uuid AND facility_id = $2", uuid: true },
    TICKET: { sql: "SELECT 'TKT-' || lpad(number::text, 4, '0') || ' · ' || title AS title FROM tickets WHERE id = $1::uuid AND facility_id = $2", uuid: true },
  };

  /** The thread on a record, created on first use. Callers check facility access. */
  async function ensureRecordThread(db: pg.Pool | pg.PoolClient, facilityId: string, recordKind: unknown, recordId: string, userId: string) {
    const source = typeof recordKind === "string" && Object.prototype.hasOwnProperty.call(RECORD_SOURCES, recordKind) ? RECORD_SOURCES[recordKind as RecordKind] : null;
    if (!source) throw new RequestError(400, "Threads attach to an incident, action, handover or ticket");
    if (!FACILITY_ID.test(recordId) || (source.uuid && !UUID.test(recordId))) throw new RequestError(404, "That record is not part of this facility");
    const record = await db.query(source.sql, [recordId, facilityId]);
    if (!record.rowCount) throw new RequestError(404, "That record is not part of this facility");
    const inserted = await db.query(
      `INSERT INTO conversations (id, facility_id, kind, title, record_kind, record_id, created_by)
       VALUES ($1, $2, 'RECORD', $3, $4, $5, $6)
       ON CONFLICT (facility_id, record_kind, record_id) WHERE kind = 'RECORD' DO NOTHING
       RETURNING id`,
      [randomUUID(), facilityId, String(record.rows[0].title).slice(0, 120), recordKind, recordId, userId],
    );
    if (inserted.rowCount) {
      await audit(db, { facilityId, conversationId: inserted.rows[0].id, actor: userId, action: "CONVERSATION_CREATED", detail: { recordKind, recordId } });
      return { id: inserted.rows[0].id as string, created: true };
    }
    const existing = await db.query(
      "SELECT id FROM conversations WHERE facility_id = $1 AND kind = 'RECORD' AND record_kind = $2 AND record_id = $3",
      [facilityId, recordKind, recordId],
    );
    return { id: existing.rows[0].id as string, created: false };
  }

  app.post("/api/messages/facilities/:facilityId/record-threads", requireAuth, route(async (req, res) => {
    const userId = req.userId!;
    const facilityId = String(req.params.facilityId);
    await requireStaff(userId, facilityId);
    const recordId = typeof req.body?.recordId === "string" ? req.body.recordId : "";
    const thread = await ensureRecordThread(pool, facilityId, req.body?.recordKind, recordId, userId);
    res.status(thread.created ? 201 : 200).json({ id: thread.id });
  }));

  /** Tickets raised from messages in this conversation, as far as the caller may see them. */
  async function messageTickets(granted: Access, userId: string) {
    const result = await pool.query(
      `SELECT t.id, t.number, t.status, t.source_message_id, th.id AS thread_id
       FROM tickets t
       LEFT JOIN conversations th ON th.facility_id = t.facility_id AND th.kind = 'RECORD'
         AND th.record_kind = 'TICKET' AND th.record_id = t.id::text
       WHERE t.source_conversation_id = $1
         AND ($2 = 'STAFF' OR (t.requester_user_id = $3 AND EXISTS (
           SELECT 1 FROM conversation_members g
           WHERE g.conversation_id = th.id AND g.user_id = $3 AND g.member_kind = 'GUEST' AND g.removed_at IS NULL)))`,
      [granted.conversation.id, granted.as, userId],
    );
    return result.rows.map((row) => ({
      messageId: row.source_message_id as string,
      id: row.id as string,
      number: Number(row.number),
      status: row.status as string,
      threadId: (row.thread_id as string | null) ?? null,
    }));
  }

  app.get("/api/messages/conversations/:conversationId", requireAuth, route(async (req, res) => {
    const userId = req.userId!;
    const granted = await access(userId, String(req.params.conversationId));
    const after = typeof req.query.after === "string" && !Number.isNaN(Date.parse(req.query.after)) ? req.query.after : null;
    const [list, people, tickets, ticketWriter] = await Promise.all([
      messagesFor(granted.conversation.id, after),
      members(granted.conversation.id),
      messageTickets(granted, userId),
      granted.as === "STAFF" ? canWrite(userId, granted.conversation.facility_id) : Promise.resolve(false),
    ]);
    await markRead(granted, userId);
    const { conversation } = granted;
    const other = conversation.kind === "DIRECT" ? people.find((person) => person.userId !== userId)?.name : null;
    res.json({
      conversation: {
        id: conversation.id,
        facilityId: conversation.facility_id,
        facilityName: conversation.facility_name,
        kind: conversation.kind,
        title: other ?? conversation.title ?? "Conversation",
        recordKind: conversation.record_kind,
        recordId: conversation.record_id,
      },
      you: { userId, as: granted.as, canManage: granted.canManage, canCreateTickets: ticketWriter },
      // Staff reach the channel and record threads through their facility
      // grant; guests are always listed by name.
      audience: conversation.kind === "CHANNEL" || conversation.kind === "RECORD"
        ? `Everyone with access to ${conversation.facility_name}` : null,
      members: people,
      messages: list,
      tickets,
    });
  }));

  app.post("/api/messages/conversations/:conversationId/messages", requireAuth, route(async (req, res) => {
    const userId = req.userId!;
    const granted = await access(userId, String(req.params.conversationId));
    const body = typeof req.body?.body === "string" ? req.body.body.trim() : "";
    if (!body) throw new RequestError(400, "Write a message first");
    if (body.length > MAX_BODY) throw new RequestError(400, `Keep messages to ${MAX_BODY.toLocaleString()} characters`);
    const recent = await pool.query(
      "SELECT count(*)::int AS count FROM messages WHERE author_user_id = $1 AND created_at > now() - interval '1 minute'",
      [userId],
    );
    if (recent.rows[0].count >= MESSAGES_PER_MINUTE) throw new RequestError(429, "You are sending messages too quickly. Wait a moment.");
    const id = randomUUID();
    const encrypted = encryptMessage(body, { messageId: id, conversationId: granted.conversation.id });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const inserted = await client.query(
        `INSERT INTO messages (id, conversation_id, author_user_id, body_ciphertext, body_iv, body_tag, key_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING created_at`,
        [id, granted.conversation.id, userId, encrypted.ciphertext, encrypted.iv, encrypted.tag, encrypted.keyId],
      );
      await client.query("UPDATE conversations SET last_message_at = $2 WHERE id = $1", [granted.conversation.id, inserted.rows[0].created_at]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    await markRead(granted, userId);
    res.status(201).json({ id });
  }));

  app.post("/api/messages/conversations/:conversationId/members", requireAuth, route(async (req, res) => {
    const userId = req.userId!;
    const granted = await access(userId, String(req.params.conversationId));
    if (granted.as !== "STAFF" || granted.conversation.kind !== "GROUP") throw new RequestError(409, "People can only be added to group conversations");
    const memberId = req.body?.userId;
    if (typeof memberId !== "string" || !await staffView(memberId, granted.conversation.facility_id)) {
      throw new RequestError(400, "That person needs access to this facility");
    }
    const count = await pool.query(
      "SELECT count(*)::int AS count FROM conversation_members WHERE conversation_id = $1 AND removed_at IS NULL",
      [granted.conversation.id],
    );
    if (count.rows[0].count > MAX_GROUP_MEMBERS) throw new RequestError(409, "This group is full");
    await pool.query(
      `INSERT INTO conversation_members (conversation_id, user_id, member_kind, added_by)
       VALUES ($1, $2, 'STAFF', $3)
       ON CONFLICT (conversation_id, user_id) DO UPDATE SET removed_at = NULL, member_kind = 'STAFF', display_label = NULL`,
      [granted.conversation.id, memberId, userId],
    );
    await audit(pool, { facilityId: granted.conversation.facility_id, conversationId: granted.conversation.id, actor: userId, action: "MEMBER_ADDED", target: memberId });
    res.status(201).json({ members: await members(granted.conversation.id) });
  }));

  app.post("/api/messages/conversations/:conversationId/invites", requireAuth, route(async (req, res) => {
    const userId = req.userId!;
    const granted = await access(userId, String(req.params.conversationId));
    if (!granted.canManage) {
      throw new RequestError(403, granted.conversation.kind === "DIRECT"
        ? "Guests can be invited to groups, the facility channel and record threads, not direct messages"
        : "Inviting guests needs an operator or engineer seat on this facility");
    }
    const guestLabel = typeof req.body?.guestLabel === "string" ? req.body.guestLabel.trim() : "";
    if (!guestLabel) throw new RequestError(400, "Say who the guest is, for example: Ahmed R., CoolFlow OEM");
    if (guestLabel.length > 80) throw new RequestError(400, "Keep the guest's name to 80 characters");
    const token = randomBytes(24).toString("base64url");
    const expiresAt = new Date(Date.now() + INVITE_TTL_HOURS * 3_600_000);
    const inviteId = randomUUID();
    await pool.query(
      `INSERT INTO conversation_invites (id, conversation_id, token_hash, guest_label, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [inviteId, granted.conversation.id, hashInviteToken(token), guestLabel, userId, expiresAt.toISOString()],
    );
    await audit(pool, {
      facilityId: granted.conversation.facility_id, conversationId: granted.conversation.id, actor: userId,
      action: "GUEST_INVITED", detail: { inviteId, guestLabel },
    });
    res.status(201).json({ url: `${baseUrlFor(req)}/guest/invite/${token}`, expiresAt: expiresAt.toISOString(), guestLabel });
  }));

  app.post("/api/messages/invites/accept", requireAuth, route(async (req, res) => {
    const userId = req.userId!;
    const token = typeof req.body?.token === "string" ? req.body.token : "";
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) throw new RequestError(404, "This invitation is not valid or has expired");
    await ensureUser(userId);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const found = await client.query(
        `SELECT i.id, i.conversation_id, i.guest_label, c.facility_id
         FROM conversation_invites i JOIN conversations c ON c.id = i.conversation_id
         WHERE i.token_hash = $1 AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
         FOR UPDATE OF i`,
        [hashInviteToken(token)],
      );
      const invite = found.rows[0];
      if (!invite) throw new RequestError(404, "This invitation is not valid or has expired");
      if (await staffView(userId, invite.facility_id)) {
        throw new RequestError(409, "You already have staff access to this facility. Open Messages in Wattr instead.");
      }
      await client.query(
        `INSERT INTO conversation_members (conversation_id, user_id, member_kind, display_label, added_by, last_read_at)
         SELECT $1, $2, 'GUEST', $3, created_by, NULL FROM conversation_invites WHERE id = $4
         ON CONFLICT (conversation_id, user_id)
         DO UPDATE SET removed_at = NULL, member_kind = 'GUEST', display_label = EXCLUDED.display_label`,
        [invite.conversation_id, userId, invite.guest_label, invite.id],
      );
      await client.query("UPDATE conversation_invites SET used_by = $2, used_at = now() WHERE id = $1", [invite.id, userId]);
      await audit(client, {
        facilityId: invite.facility_id, conversationId: invite.conversation_id, actor: userId,
        action: "GUEST_JOINED", target: userId, detail: { inviteId: invite.id },
      });
      await client.query("COMMIT");
      res.json({ conversationId: invite.conversation_id });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }));

  app.post("/api/messages/conversations/:conversationId/members/:userId/remove", requireAuth, route(async (req, res) => {
    const userId = req.userId!;
    const granted = await access(userId, String(req.params.conversationId));
    if (!granted.canManage) throw new RequestError(403, "Removing guests needs an operator or engineer seat on this facility");
    const target = String(req.params.userId);
    const removed = await pool.query(
      `UPDATE conversation_members SET removed_at = now()
       WHERE conversation_id = $1 AND user_id = $2 AND member_kind = 'GUEST' AND removed_at IS NULL`,
      [granted.conversation.id, target],
    );
    if (!removed.rowCount) throw new RequestError(404, "That guest is not in this conversation");
    // Outstanding invitations to this conversation stop working too.
    const revoked = await pool.query(
      "UPDATE conversation_invites SET revoked_at = now() WHERE conversation_id = $1 AND used_at IS NULL AND revoked_at IS NULL",
      [granted.conversation.id],
    );
    await audit(pool, {
      facilityId: granted.conversation.facility_id, conversationId: granted.conversation.id, actor: userId,
      action: "GUEST_REMOVED", target, detail: { invitesRevoked: revoked.rowCount },
    });
    res.json({ members: await members(granted.conversation.id) });
  }));

  return { access, ensureRecordThread, audit, canWrite };
}

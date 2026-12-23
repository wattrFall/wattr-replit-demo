/**
 * Tickets: raised by staff, often straight from a message, worked through one
 * workflow with a due time, and discussed in their own thread.
 *
 * Who can do what:
 *  - Staff with a view grant see every ticket on the facility.
 *  - Operators and engineers create tickets, assign them, change status and add
 *    notes.
 *  - A guest who asked for a ticket (their message became it) sees that ticket
 *    while they are in its thread, and can give the customer's permission for
 *    work on their equipment. Nothing else.
 * A message becomes a ticket only if the person creating it can read that
 * message's conversation. Anything a caller cannot reach answers 404.
 */
import type { RequestHandler, Response } from "express";
import type pg from "pg";
import { randomUUID } from "node:crypto";
import type { Capability } from "../src/lib/security/rolePolicy";
import {
  checkTransition,
  detectAssets,
  guessType,
  needsPermissionByDefault,
  nextStatuses,
  targetHours,
  TICKET_STATUSES,
  TICKET_TYPES,
  titleFrom,
  type TicketDetail,
  type TicketDraft,
  type TicketSeverity,
  type TicketStatus,
  type TicketType,
} from "../src/lib/tickets/tickets";
import { decryptMessage, encryptText, messageKey, MessagingUnavailableError } from "./message-crypto";
import { facilityPeople, personName } from "./handover-data";
import { RequestError, type Access } from "./messaging-routes";
import {
  dbNow,
  descriptionLabel,
  eventNoteLabel,
  getTicketRow,
  guestTickets,
  listTickets,
  ticketDescription,
  ticketEvents,
  toSummary,
  type TicketRow,
} from "./ticket-data";

type TicketRequest = Parameters<RequestHandler>[0] & { userId?: string };
type FacilityPermission = { organization_id: string; role: string };

export type TicketRouteDependencies = {
  app: {
    get: (path: string, ...handlers: RequestHandler[]) => unknown;
    post: (path: string, ...handlers: RequestHandler[]) => unknown;
  };
  pool: pg.Pool;
  requireAuth: RequestHandler;
  organizationId: string;
  facilityPermission: (userId: string, facilityId: string, capability?: Capability) => Promise<FacilityPermission | undefined>;
  messaging: {
    access: (userId: string, conversationId: string) => Promise<Access>;
    ensureRecordThread: (db: pg.Pool | pg.PoolClient, facilityId: string, recordKind: unknown, recordId: string, userId: string) => Promise<{ id: string; created: boolean }>;
    audit: (db: pg.Pool | pg.PoolClient, entry: {
      facilityId: string; conversationId: string | null; actor: string; action: string; target?: string | null; detail?: Record<string, unknown>;
    }) => Promise<void>;
  };
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RECORD_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_TITLE = 160;
const MAX_DESCRIPTION = 8000;
const MAX_NOTE = 2000;
const TICKETS_PER_MINUTE = 20;
const CONTEXT_MESSAGES = 3;

const ticketNotFound = () => new RequestError(404, "Ticket not found");

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";

export function registerTicketRoutes(deps: TicketRouteDependencies) {
  const { app, pool, requireAuth, organizationId, messaging } = deps;

  const route = (handler: (req: TicketRequest, res: Response) => Promise<unknown>): RequestHandler =>
    async (req, res, next) => {
      try {
        await handler(req as TicketRequest, res);
      } catch (error) {
        if (error instanceof RequestError) return void res.status(error.status).json({ error: error.message, ...(error as RequestError & { extra?: object }).extra });
        if (error instanceof MessagingUnavailableError) return void res.status(503).json({ error: "Tickets are not configured for this Wattr environment" });
        next(error);
      }
    };

  const staffView = (userId: string, facilityId: string) => deps.facilityPermission(userId, facilityId, "view");
  const canWrite = async (userId: string, facilityId: string) =>
    Boolean(await deps.facilityPermission(userId, facilityId, "operate") || await deps.facilityPermission(userId, facilityId, "engineer"));

  async function requireStaff(userId: string, facilityId: string) {
    if (!RECORD_ID.test(facilityId)) throw new RequestError(404, "Facility unavailable");
    const permission = await staffView(userId, facilityId);
    if (!permission) throw new RequestError(404, "Facility unavailable");
    return permission;
  }

  async function requireWriter(userId: string, facilityId: string) {
    const permission = await requireStaff(userId, facilityId);
    if (!await canWrite(userId, facilityId)) throw new RequestError(403, "Creating and updating tickets needs an operator or engineer seat on this facility");
    return permission;
  }

  async function isActiveGuest(db: pg.Pool | pg.PoolClient, conversationId: string | null, userId: string) {
    if (!conversationId) return false;
    const result = await db.query(
      "SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2 AND member_kind = 'GUEST' AND removed_at IS NULL",
      [conversationId, userId],
    );
    return Boolean(result.rowCount);
  }

  /** Who the caller is to this ticket, or 404. */
  async function ticketAccess(userId: string, ticketId: string) {
    if (!UUID.test(ticketId)) throw ticketNotFound();
    const row = await getTicketRow(pool, organizationId, ticketId);
    if (!row) throw ticketNotFound();
    if (await staffView(userId, row.facility_id)) {
      return { row, as: "STAFF" as const, canWrite: await canWrite(userId, row.facility_id) };
    }
    if (row.requester_kind === "GUEST" && row.requester_user_id === userId && await isActiveGuest(pool, row.thread_id, userId)) {
      return { row, as: "GUEST" as const, canWrite: false };
    }
    throw ticketNotFound();
  }

  async function addEvent(db: pg.PoolClient, entry: {
    ticketId: string; facilityId: string; actor: string; actorKind?: "STAFF" | "GUEST";
    kind: "CREATED" | "NOTE" | "ASSIGNED" | "STATUS" | "PERMISSION";
    fromStatus?: string | null; toStatus?: string | null; fromOwner?: string | null; toOwner?: string | null; note?: string;
  }) {
    const id = randomUUID();
    const sealed = entry.note ? encryptText(entry.note, eventNoteLabel(entry.ticketId, id)) : null;
    await db.query(
      `INSERT INTO ticket_events (id, ticket_id, facility_id, actor_user_id, actor_kind, kind, from_status, to_status,
                                  from_owner_user_id, to_owner_user_id, note_ciphertext, note_iv, note_tag, key_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [id, entry.ticketId, entry.facilityId, entry.actor, entry.actorKind ?? "STAFF", entry.kind,
        entry.fromStatus ?? null, entry.toStatus ?? null, entry.fromOwner ?? null, entry.toOwner ?? null,
        sealed?.ciphertext ?? null, sealed?.iv ?? null, sealed?.tag ?? null, sealed?.keyId ?? null],
    );
  }

  async function transaction<T>(work: (client: pg.PoolClient) => Promise<T>) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /** The ticket, locked for an update, checked against what the caller last saw. */
  async function lockTicket(client: pg.PoolClient, ticketId: string) {
    const locked = await client.query("SELECT status, owner_user_id, needs_customer_permission, permission_recorded_at FROM tickets WHERE id = $1 FOR UPDATE", [ticketId]);
    if (!locked.rowCount) throw ticketNotFound();
    return locked.rows[0] as { status: TicketStatus; owner_user_id: string | null; needs_customer_permission: boolean; permission_recorded_at: string | null };
  }

  function optionalNote(value: unknown) {
    const note = text(value);
    if (note.length > MAX_NOTE) throw new RequestError(400, `Keep notes to ${MAX_NOTE.toLocaleString()} characters`);
    return note;
  }

  async function detail(row: TicketRow, userId: string, as: "STAFF" | "GUEST", writer: boolean): Promise<TicketDetail> {
    const now = await dbNow(pool);
    const [events, sourceLabel] = await Promise.all([
      ticketEvents(pool, row.id),
      as === "STAFF" && row.source_conversation_id ? sourceConversationLabel(row.source_conversation_id) : Promise.resolve(null),
    ]);
    const description = ticketDescription(row);
    const summary = toSummary(row, now);
    const permissionOpen = row.needs_customer_permission && !row.permission_recorded_at && !["RESOLVED", "CLOSED", "CANCELLED"].includes(row.status);
    return {
      ...summary,
      description,
      descriptionUnreadable: description === null,
      events,
      source: as === "STAFF" && row.source_conversation_id && row.source_message_id
        ? { conversationId: row.source_conversation_id, messageId: row.source_message_id, label: sourceLabel ?? "a conversation" }
        : null,
      nextStatuses: writer ? [...nextStatuses(row.status)] : [],
      you: {
        userId,
        as,
        canWrite: writer,
        canRecordPermission: permissionOpen && (writer || (as === "GUEST" && row.requester_user_id === userId)),
      },
    };
  }

  /** A label that names a channel or record thread, but not who is in a private conversation. */
  async function sourceConversationLabel(conversationId: string) {
    const result = await pool.query("SELECT kind, title FROM conversations WHERE id = $1", [conversationId]);
    const conversation = result.rows[0];
    if (!conversation) return null;
    if (conversation.kind === "CHANNEL" || conversation.kind === "RECORD") return conversation.title as string;
    return conversation.kind === "DIRECT" ? "a direct message" : "a group conversation";
  }

  /** The message, if the caller may read its conversation and it is on this facility. */
  async function readableMessage(userId: string, facilityId: string, messageId: string) {
    if (!UUID.test(messageId)) throw new RequestError(404, "Message not found");
    const found = await pool.query(
      `SELECT x.id, x.conversation_id, x.author_user_id, x.body_ciphertext, x.body_iv, x.body_tag, x.key_id, x.created_at,
              c.facility_id, c.kind, m.member_kind AS author_kind, m.display_label AS author_label, m.removed_at AS author_removed_at,
              ${personName("u")} AS author_person
       FROM messages x
       JOIN conversations c ON c.id = x.conversation_id
       JOIN users u ON u.id = x.author_user_id
       LEFT JOIN conversation_members m ON m.conversation_id = x.conversation_id AND m.user_id = x.author_user_id
       WHERE x.id = $1`,
      [messageId],
    );
    const message = found.rows[0];
    if (!message || message.facility_id !== facilityId) throw new RequestError(404, "Message not found");
    let granted: Access;
    try {
      granted = await messaging.access(userId, message.conversation_id);
    } catch {
      throw new RequestError(404, "Message not found");
    }
    if (granted.as !== "STAFF") throw new RequestError(404, "Message not found");
    const body = decryptMessage(message, { messageId: message.id, conversationId: message.conversation_id });
    if (body === null) throw new RequestError(409, "That message can't be decrypted with the current key");
    const guest = message.author_kind === "GUEST";
    return {
      id: message.id as string,
      conversationId: message.conversation_id as string,
      createdAt: new Date(message.created_at).toISOString(),
      body,
      authorId: message.author_user_id as string,
      authorKind: (guest ? "GUEST" : "STAFF") as "STAFF" | "GUEST",
      authorName: (guest ? message.author_label : message.author_person) as string,
      guestStillInConversation: guest && !message.author_removed_at,
    };
  }

  async function existingTicketFor(messageId: string) {
    const result = await pool.query("SELECT id, number FROM tickets WHERE source_message_id = $1", [messageId]);
    return result.rows[0] ? { id: result.rows[0].id as string, number: Number(result.rows[0].number) } : null;
  }

  // ------------------------------------------------------------------ routes

  app.get("/api/tickets/facilities/:facilityId", requireAuth, route(async (req, res) => {
    const userId = req.userId!;
    const facilityId = String(req.params.facilityId);
    const permission = await requireStaff(userId, facilityId);
    messageKey();
    const [rows, writer, people, assets, incidents, now] = await Promise.all([
      listTickets(pool, facilityId),
      canWrite(userId, facilityId),
      facilityPeople(pool, facilityId, permission.organization_id),
      pool.query("SELECT id, name, kind FROM assets WHERE facility_id = $1 ORDER BY kind, id", [facilityId]),
      pool.query("SELECT id, title FROM incidents WHERE facility_id = $1 AND status = 'OPEN' ORDER BY id", [facilityId]),
      dbNow(pool),
    ]);
    res.json({
      userId,
      canWrite: writer,
      now: now.toISOString(),
      tickets: rows.map((row) => toSummary(row, now)),
      people,
      assets: assets.rows,
      incidents: incidents.rows,
      targets: Object.fromEntries(TICKET_TYPES.map((type) => [type, type === "TROUBLE"
        ? { 1: targetHours(type, 1), 2: targetHours(type, 2), 3: targetHours(type, 3) }
        : targetHours(type, null)])),
    });
  }));

  /** A ticket prefilled from a message, for the person to check and edit. */
  app.get("/api/tickets/facilities/:facilityId/draft", requireAuth, route(async (req, res) => {
    const userId = req.userId!;
    const facilityId = String(req.params.facilityId);
    await requireWriter(userId, facilityId);
    messageKey();
    const message = await readableMessage(userId, facilityId, String(req.query.message ?? ""));
    const [previous, assets, existing] = await Promise.all([
      pool.query(
        `SELECT x.id, x.body_ciphertext, x.body_iv, x.body_tag, x.key_id, x.created_at,
                COALESCE(m.display_label, ${personName("u")}) AS author_name
         FROM messages x JOIN users u ON u.id = x.author_user_id
         LEFT JOIN conversation_members m ON m.conversation_id = x.conversation_id AND m.user_id = x.author_user_id
         WHERE x.conversation_id = $1 AND (x.created_at, x.id) < (SELECT s.created_at, s.id FROM messages s WHERE s.id = $2)
         ORDER BY x.created_at DESC, x.id DESC LIMIT $3`,
        [message.conversationId, message.id, CONTEXT_MESSAGES],
      ),
      pool.query("SELECT id, name, kind FROM assets WHERE facility_id = $1 ORDER BY kind, id", [facilityId]),
      existingTicketFor(message.id),
    ]);
    const guess = guessType(message.body);
    const asset = detectAssets(message.body, assets.rows as Array<{ id: string; name: string; kind: string }>)[0] ?? null;
    const draft: TicketDraft = {
      facilityId,
      source: {
        messageId: message.id,
        conversationId: message.conversationId,
        label: await sourceConversationLabel(message.conversationId) ?? "a conversation",
        authorName: message.authorName,
        authorKind: message.authorKind,
        createdAt: message.createdAt,
        body: message.body,
      },
      context: previous.rows.reverse().flatMap((row) => {
        const body = decryptMessage(row, { messageId: row.id, conversationId: message.conversationId });
        return body === null ? [] : [{ authorName: row.author_name as string, createdAt: new Date(row.created_at).toISOString(), body }];
      }),
      title: titleFrom(message.body),
      type: guess.type,
      severity: guess.severity,
      typeReason: guess.reason,
      assetId: asset?.id ?? null,
      needsCustomerPermission: needsPermissionByDefault(guess.type, asset?.kind ?? null),
      requester: { kind: message.authorKind, label: message.authorName.slice(0, 80) },
      canAddRequesterToThread: message.guestStillInConversation,
      existingTicket: existing,
    };
    res.json(draft);
  }));

  app.post("/api/tickets/facilities/:facilityId", requireAuth, route(async (req, res) => {
    const userId = req.userId!;
    const facilityId = String(req.params.facilityId);
    await requireWriter(userId, facilityId);
    messageKey();

    const type = req.body?.type as TicketType;
    if (!TICKET_TYPES.includes(type)) throw new RequestError(400, "Choose trouble, remote hands or interconnection");
    // Ticket severity is a JSON number; coercion would accept booleans, arrays and strings.
    const severity = type === "TROUBLE" ? req.body?.severity : null;
    if (type === "TROUBLE" && ![1, 2, 3].includes(severity as number)) throw new RequestError(400, "Choose a severity from 1 (most urgent) to 3");
    const title = text(req.body?.title);
    if (!title) throw new RequestError(400, "Give the ticket a title");
    if (title.length > MAX_TITLE) throw new RequestError(400, `Keep the title to ${MAX_TITLE} characters`);
    const description = typeof req.body?.description === "string" ? req.body.description.trim() : "";
    if (description.length > MAX_DESCRIPTION) throw new RequestError(400, `Keep the description to ${MAX_DESCRIPTION.toLocaleString()} characters`);
    const ownerUserId = req.body?.ownerUserId ? String(req.body.ownerUserId) : null;
    if (ownerUserId && !await staffView(ownerUserId, facilityId)) throw new RequestError(400, "The owner needs access to this facility");
    const assetId = req.body?.assetId ? String(req.body.assetId) : null;
    if (assetId && !(RECORD_ID.test(assetId) && (await pool.query("SELECT 1 FROM assets WHERE id = $1 AND facility_id = $2", [assetId, facilityId])).rowCount)) {
      throw new RequestError(400, "That asset is not part of this facility");
    }
    const incidentId = req.body?.incidentId ? String(req.body.incidentId) : null;
    if (incidentId && !(RECORD_ID.test(incidentId) && (await pool.query("SELECT 1 FROM incidents WHERE id = $1 AND facility_id = $2", [incidentId, facilityId])).rowCount)) {
      throw new RequestError(400, "That incident is not part of this facility");
    }
    const needsCustomerPermission = req.body?.needsCustomerPermission === true;

    const sourceMessageId = req.body?.sourceMessageId ? String(req.body.sourceMessageId) : null;
    const source = sourceMessageId ? await readableMessage(userId, facilityId, sourceMessageId) : null;
    if (source) {
      const existing = await existingTicketFor(source.id);
      if (existing) throw Object.assign(new RequestError(409, "That message already has a ticket"), { extra: { ticket: existing } });
    }
    // The requester comes from the message itself, never from the request body.
    const creator = await pool.query(`SELECT ${personName("u")} AS name FROM users u WHERE u.id = $1`, [userId]);
    const requester = source
      ? { kind: source.authorKind, userId: source.authorId, label: source.authorName.slice(0, 80) }
      : { kind: "STAFF" as const, userId, label: String(creator.rows[0]?.name ?? "Staff").slice(0, 80) };
    const addGuest = req.body?.addRequesterToThread === true && source?.authorKind === "GUEST" && source.guestStillInConversation;

    const recent = await pool.query(
      "SELECT count(*)::int AS count FROM tickets WHERE created_by = $1 AND created_at > now() - interval '1 minute'",
      [userId],
    );
    if (recent.rows[0].count >= TICKETS_PER_MINUTE) throw new RequestError(429, "You are creating tickets too quickly. Wait a moment.");

    const id = randomUUID();
    const sealed = encryptText(description, descriptionLabel(id));
    const created = await transaction(async (client) => {
      const inserted = await client.query(
        `INSERT INTO tickets (id, facility_id, type, severity, title, description_ciphertext, description_iv, description_tag, key_id,
                              requester_kind, requester_user_id, requester_label, owner_user_id, asset_id, incident_id,
                              needs_customer_permission, due_at, source_message_id, source_conversation_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
                 now() + make_interval(hours => $17), $18, $19, $20)
         RETURNING number`,
        [id, facilityId, type, severity, title, sealed.ciphertext, sealed.iv, sealed.tag, sealed.keyId,
          requester.kind, requester.userId, requester.label, ownerUserId, assetId, incidentId,
          needsCustomerPermission, targetHours(type, severity as TicketSeverity | null), source?.id ?? null, source?.conversationId ?? null, userId],
      );
      await addEvent(client, { ticketId: id, facilityId, actor: userId, kind: "CREATED", toStatus: "NEW", toOwner: ownerUserId });
      const thread = await messaging.ensureRecordThread(client, facilityId, "TICKET", id, userId);
      if (addGuest && source) {
        await client.query(
          `INSERT INTO conversation_members (conversation_id, user_id, member_kind, display_label, added_by)
           VALUES ($1, $2, 'GUEST', $3, $4)
           ON CONFLICT (conversation_id, user_id) DO UPDATE SET removed_at = NULL, member_kind = 'GUEST', display_label = EXCLUDED.display_label`,
          [thread.id, source.authorId, source.authorName.slice(0, 80), userId],
        );
        await messaging.audit(client, {
          facilityId, conversationId: thread.id, actor: userId, action: "GUEST_ADDED", target: source.authorId,
          detail: { ticketId: id, fromConversationId: source.conversationId },
        });
      }
      return { number: Number(inserted.rows[0].number), threadId: thread.id };
    });
    res.status(201).json({ id, number: created.number, threadId: created.threadId });
  }));

  app.get("/api/tickets/guest", requireAuth, route(async (req, res) => {
    messageKey();
    const now = await dbNow(pool);
    res.json((await guestTickets(pool, organizationId, req.userId!)).map((row) => toSummary(row, now)));
  }));

  app.get("/api/tickets/:ticketId", requireAuth, route(async (req, res) => {
    const userId = req.userId!;
    messageKey();
    const granted = await ticketAccess(userId, String(req.params.ticketId));
    res.json(await detail(granted.row, userId, granted.as, granted.canWrite));
  }));

  app.post("/api/tickets/:ticketId/status", requireAuth, route(async (req, res) => {
    const userId = req.userId!;
    const granted = await ticketAccess(userId, String(req.params.ticketId));
    if (!granted.canWrite) throw new RequestError(403, "Changing a ticket's status needs an operator or engineer seat on this facility");
    const to = req.body?.to as TicketStatus;
    if (!TICKET_STATUSES.includes(to)) throw new RequestError(400, "Choose a status");
    const note = optionalNote(req.body?.note);
    if ((to === "CANCELLED" || to === "RESOLVED") && !note) {
      throw new RequestError(400, to === "CANCELLED" ? "Say why the ticket is cancelled" : "Say what resolved it");
    }
    await transaction(async (client) => {
      const current = await lockTicket(client, granted.row.id);
      const check = checkTransition({
        status: current.status, needsCustomerPermission: current.needs_customer_permission, permissionRecorded: Boolean(current.permission_recorded_at),
      }, to);
      if (!check.ok) throw new RequestError(409, check.reason);
      await client.query(
        `UPDATE tickets SET status = $2, updated_at = now(),
           resolved_at = CASE WHEN $2 IN ('RESOLVED','CLOSED') THEN COALESCE(resolved_at, now()) ELSE NULL END,
           closed_at = CASE WHEN $2 IN ('CLOSED','CANCELLED') THEN now() ELSE NULL END
         WHERE id = $1`,
        [granted.row.id, to],
      );
      await addEvent(client, { ticketId: granted.row.id, facilityId: granted.row.facility_id, actor: userId, kind: "STATUS", fromStatus: current.status, toStatus: to, note });
    });
    const row = await getTicketRow(pool, organizationId, granted.row.id);
    res.json(await detail(row!, userId, "STAFF", true));
  }));

  app.post("/api/tickets/:ticketId/assign", requireAuth, route(async (req, res) => {
    const userId = req.userId!;
    const granted = await ticketAccess(userId, String(req.params.ticketId));
    if (!granted.canWrite) throw new RequestError(403, "Assigning tickets needs an operator or engineer seat on this facility");
    const ownerUserId = req.body?.ownerUserId ? String(req.body.ownerUserId) : null;
    if (ownerUserId && !await staffView(ownerUserId, granted.row.facility_id)) throw new RequestError(400, "The owner needs access to this facility");
    const note = optionalNote(req.body?.note);
    await transaction(async (client) => {
      const current = await lockTicket(client, granted.row.id);
      if (["CLOSED", "CANCELLED"].includes(current.status)) throw new RequestError(409, "This ticket is finished");
      if (current.owner_user_id === ownerUserId) throw new RequestError(409, "That person already owns this ticket");
      await client.query("UPDATE tickets SET owner_user_id = $2, updated_at = now() WHERE id = $1", [granted.row.id, ownerUserId]);
      await addEvent(client, {
        ticketId: granted.row.id, facilityId: granted.row.facility_id, actor: userId, kind: "ASSIGNED",
        fromOwner: current.owner_user_id, toOwner: ownerUserId, note,
      });
    });
    const row = await getTicketRow(pool, organizationId, granted.row.id);
    res.json(await detail(row!, userId, "STAFF", true));
  }));

  app.post("/api/tickets/:ticketId/notes", requireAuth, route(async (req, res) => {
    const userId = req.userId!;
    const granted = await ticketAccess(userId, String(req.params.ticketId));
    if (!granted.canWrite) throw new RequestError(403, "Adding notes needs an operator or engineer seat on this facility");
    const note = optionalNote(req.body?.note);
    if (!note) throw new RequestError(400, "Write a note first");
    await transaction(async (client) => {
      await lockTicket(client, granted.row.id);
      await client.query("UPDATE tickets SET updated_at = now() WHERE id = $1", [granted.row.id]);
      await addEvent(client, { ticketId: granted.row.id, facilityId: granted.row.facility_id, actor: userId, kind: "NOTE", note });
    });
    const row = await getTicketRow(pool, organizationId, granted.row.id);
    res.status(201).json(await detail(row!, userId, "STAFF", true));
  }));

  /**
   * The customer's go-ahead for work on their equipment. The guest who asked
   * can give it themselves; an operator or engineer can record it on their
   * behalf, saying how it was given.
   */
  app.post("/api/tickets/:ticketId/permission", requireAuth, route(async (req, res) => {
    const userId = req.userId!;
    const granted = await ticketAccess(userId, String(req.params.ticketId));
    const isRequester = granted.as === "GUEST" && granted.row.requester_user_id === userId;
    if (!granted.canWrite && !isRequester) throw new RequestError(403, "Only the customer who asked, or an operator or engineer, can record permission");
    const note = optionalNote(req.body?.note);
    if (granted.as === "STAFF" && !note) throw new RequestError(400, "Say how the customer gave permission, for example: confirmed by phone with Ahmed at 10:05");
    await transaction(async (client) => {
      const current = await lockTicket(client, granted.row.id);
      if (!current.needs_customer_permission) throw new RequestError(409, "This ticket doesn't need the customer's permission");
      if (current.permission_recorded_at) throw new RequestError(409, "Permission is already recorded");
      if (["RESOLVED", "CLOSED", "CANCELLED"].includes(current.status)) throw new RequestError(409, "This ticket is finished");
      await client.query(
        "UPDATE tickets SET permission_recorded_at = now(), permission_recorded_by = $2, updated_at = now() WHERE id = $1",
        [granted.row.id, userId],
      );
      await addEvent(client, {
        ticketId: granted.row.id, facilityId: granted.row.facility_id, actor: userId, actorKind: granted.as, kind: "PERMISSION",
        note: note || undefined,
      });
    });
    const row = await getTicketRow(pool, organizationId, granted.row.id);
    res.json(await detail(row!, userId, granted.as, granted.canWrite));
  }));
}

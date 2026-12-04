/**
 * Shift handover and open-action APIs.
 *
 * Reading needs a facility view grant. Changing anything needs an operator or
 * engineer seat on the facility. Every change to an action appends to its
 * history, and an issued handover is frozen: the database rejects any later
 * edit except a single acknowledgement by someone other than its author.
 */
import type { Request, RequestHandler, Response } from "express";
import type pg from "pg";
import { randomUUID } from "node:crypto";
import type { Capability } from "../src/lib/security/rolePolicy";
import { ACTION_PRIORITIES, ACTION_STATUSES, type ActionStatus } from "../src/lib/handover/handover";
import {
  actionHistory,
  currentHandoverContents,
  facilityPeople,
  getAction,
  getHandover,
  listActions,
  listHandovers,
} from "./handover-data";

type HandoverRequest = Request & { userId?: string };
type FacilityPermission = { organization_id: string; role: string };

export type HandoverRouteDependencies = {
  app: {
    get: (path: string, ...handlers: RequestHandler[]) => unknown;
    post: (path: string, ...handlers: RequestHandler[]) => unknown;
  };
  pool: pg.Pool;
  requireAuth: RequestHandler;
  ensureDemoAccess: (userId: string) => Promise<void>;
  requireFacilityAccess: (userId: string, facilityId: string, res: Response, capability?: Capability) => Promise<FacilityPermission | undefined>;
  facilityPermission: (userId: string, facilityId: string, capability?: Capability) => Promise<FacilityPermission | undefined>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RECORD_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const WRITE_FORBIDDEN = "Updating handover records needs an operator or engineer seat on this facility.";

const text = (value: unknown, max: number) => typeof value === "string" ? value.trim().slice(0, max + 1) : "";
const optionalId = (value: unknown) => value === undefined || value === null || value === "" ? null : value;

class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function registerHandoverRoutes(deps: HandoverRouteDependencies) {
  const { app, pool, requireAuth } = deps;

  async function viewer(req: HandoverRequest, res: Response) {
    await deps.ensureDemoAccess(req.userId!);
    const facilityId = String(req.params.facilityId);
    const permission = await deps.requireFacilityAccess(req.userId!, facilityId, res);
    return permission ? { facilityId, permission } : undefined;
  }

  async function canWrite(userId: string, facilityId: string) {
    return Boolean(
      await deps.facilityPermission(userId, facilityId, "operate") ||
      await deps.facilityPermission(userId, facilityId, "engineer"),
    );
  }

  async function writer(req: HandoverRequest, res: Response) {
    const context = await viewer(req, res);
    if (!context) return undefined;
    if (!await canWrite(req.userId!, context.facilityId)) {
      res.status(403).json({ error: WRITE_FORBIDDEN });
      return undefined;
    }
    return context;
  }

  async function assertPerson(db: pg.PoolClient | pg.Pool, facilityId: string, organizationId: string, userId: unknown, label: string) {
    if (userId === null) return null;
    if (typeof userId !== "string") throw new RequestError(400, `Choose a valid ${label}`);
    const people = await facilityPeople(db, facilityId, organizationId);
    if (!people.some((person) => person.id === userId)) {
      throw new RequestError(400, `The ${label} must be someone with access to this facility`);
    }
    return userId;
  }

  function fail(res: Response, error: unknown) {
    if (error instanceof RequestError) return res.status(error.status).json({ error: error.message });
    throw error;
  }

  app.get("/api/facilities/:facilityId/handover", requireAuth, async (req: HandoverRequest, res: Response) => {
    const context = await viewer(req, res);
    if (!context) return;
    const { facilityId, permission } = context;
    const [current, handovers, people, writable] = await Promise.all([
      currentHandoverContents(pool, facilityId),
      listHandovers(pool, facilityId),
      facilityPeople(pool, facilityId, permission.organization_id),
      canWrite(req.userId!, facilityId),
    ]);
    // The most recent handover is the one the incoming shift must take on.
    const latest = handovers[0];
    const awaitingYou = latest && !latest.acknowledged_at && latest.author_user_id !== req.userId &&
      (!latest.incoming_user_id || latest.incoming_user_id === req.userId)
      ? latest : null;
    res.json({ current, handovers, people, canWrite: writable, userId: req.userId, awaitingYou });
  });

  app.get("/api/facilities/:facilityId/actions", requireAuth, async (req: HandoverRequest, res: Response) => {
    const context = await viewer(req, res);
    if (!context) return;
    const status = String(req.query.status ?? "OPEN").toUpperCase();
    if (status !== "ALL" && !ACTION_STATUSES.includes(status as ActionStatus)) {
      return res.status(400).json({ error: "Status must be OPEN, DONE, CANCELLED or ALL" });
    }
    res.json(await listActions(pool, context.facilityId, status as ActionStatus | "ALL"));
  });

  app.get("/api/facilities/:facilityId/actions/:actionId", requireAuth, async (req: HandoverRequest, res: Response) => {
    const context = await viewer(req, res);
    if (!context) return;
    const actionId = String(req.params.actionId);
    const action = UUID.test(actionId) ? await getAction(pool, context.facilityId, actionId) : undefined;
    if (!action) return res.status(404).json({ error: "Action not found" });
    res.json({ action, history: await actionHistory(pool, action.id) });
  });

  app.post("/api/facilities/:facilityId/actions", requireAuth, async (req: HandoverRequest, res: Response) => {
    const context = await writer(req, res);
    if (!context) return;
    const { facilityId, permission } = context;
    const body = req.body ?? {};
    const title = text(body.title, 160);
    const detail = text(body.detail, 2000);
    const priority = body.priority ?? "ROUTINE";
    const incidentId = optionalId(body.incidentId);
    const recommendationId = optionalId(body.recommendationId);
    const assetId = optionalId(body.assetId);
    try {
      if (!title) throw new RequestError(400, "Give the action a title");
      if (title.length > 160) throw new RequestError(400, "Keep the title to 160 characters");
      if (detail.length > 2000) throw new RequestError(400, "Keep the detail to 2,000 characters");
      if (!ACTION_PRIORITIES.includes(priority)) throw new RequestError(400, "Priority must be ROUTINE or URGENT");
      if (assetId !== null && (typeof assetId !== "string" || !RECORD_ID.test(assetId))) throw new RequestError(400, "Choose a valid asset");
      for (const [value, table, label] of [[incidentId, "incidents", "incident"], [recommendationId, "recommendations", "recommendation"]] as const) {
        if (value === null) continue;
        const found = typeof value === "string" && RECORD_ID.test(value) &&
          (await pool.query(`SELECT 1 FROM ${table} WHERE id = $1 AND facility_id = $2`, [value, facilityId])).rowCount;
        if (!found) throw new RequestError(400, `That ${label} is not part of this facility`);
      }
      const ownerUserId = await assertPerson(pool, facilityId, permission.organization_id, optionalId(body.ownerUserId), "owner");

      const id = randomUUID();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO open_actions
             (id, facility_id, title, detail, priority, owner_user_id, incident_id, recommendation_id, asset_id, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [id, facilityId, title, detail, priority, ownerUserId, incidentId, recommendationId, assetId, req.userId],
        );
        await client.query(
          `INSERT INTO open_action_updates (action_id, facility_id, actor_user_id, kind, note, to_status, to_owner_user_id)
           VALUES ($1, $2, $3, 'CREATED', $4, 'OPEN', $5)`,
          [id, facilityId, req.userId, detail, ownerUserId],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
      res.status(201).json(await getAction(pool, facilityId, id));
    } catch (error) {
      fail(res, error);
    }
  });

  app.post("/api/facilities/:facilityId/actions/:actionId/updates", requireAuth, async (req: HandoverRequest, res: Response) => {
    const context = await writer(req, res);
    if (!context) return;
    const { facilityId, permission } = context;
    const actionId = String(req.params.actionId);
    if (!UUID.test(actionId)) return res.status(404).json({ error: "Action not found" });
    const body = req.body ?? {};
    const kind = body.kind;
    const note = text(body.note, 2000);
    const client = await pool.connect();
    try {
      if (!["NOTE", "REASSIGNED", "STATUS"].includes(kind)) throw new RequestError(400, "Choose NOTE, REASSIGNED or STATUS");
      if (note.length > 2000) throw new RequestError(400, "Keep the note to 2,000 characters");
      await client.query("BEGIN");
      const current = await client.query(
        "SELECT status, owner_user_id FROM open_actions WHERE id = $1 AND facility_id = $2 FOR UPDATE",
        [actionId, facilityId],
      );
      const row = current.rows[0] as { status: ActionStatus; owner_user_id: string | null } | undefined;
      if (!row) throw new RequestError(404, "Action not found");

      let toStatus: ActionStatus = row.status;
      let toOwner = row.owner_user_id;
      if (kind === "NOTE") {
        if (!note) throw new RequestError(400, "Write the note first");
      } else if (kind === "REASSIGNED") {
        if (row.status !== "OPEN") throw new RequestError(409, "Reopen the action before reassigning it");
        toOwner = await assertPerson(client, facilityId, permission.organization_id, optionalId(body.ownerUserId), "owner");
        if (toOwner === row.owner_user_id) throw new RequestError(409, "The action already has that owner");
      } else {
        toStatus = body.status;
        if (!ACTION_STATUSES.includes(toStatus)) throw new RequestError(400, "Status must be OPEN, DONE or CANCELLED");
        if (toStatus === row.status) throw new RequestError(409, `The action is already ${toStatus.toLowerCase()}`);
        // The next engineer needs to know how it ended, not just that it did.
        if (toStatus !== "OPEN" && !note) throw new RequestError(400, "Say how the action was closed");
      }

      await client.query(
        `UPDATE open_actions
         SET status = $3, owner_user_id = $4, updated_at = now(),
             closed_at = CASE WHEN $3 = 'OPEN' THEN NULL ELSE COALESCE(closed_at, now()) END
         WHERE id = $1 AND facility_id = $2`,
        [actionId, facilityId, toStatus, toOwner],
      );
      await client.query(
        `INSERT INTO open_action_updates
           (action_id, facility_id, actor_user_id, kind, note, from_status, to_status, from_owner_user_id, to_owner_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [actionId, facilityId, req.userId, kind, note, row.status, toStatus, row.owner_user_id, toOwner],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
      return fail(res, error);
    }
    client.release();
    res.json({ action: await getAction(pool, facilityId, actionId), history: await actionHistory(pool, actionId) });
  });

  app.post("/api/facilities/:facilityId/handovers", requireAuth, async (req: HandoverRequest, res: Response) => {
    const context = await writer(req, res);
    if (!context) return;
    const { facilityId, permission } = context;
    const body = req.body ?? {};
    const shiftLabel = text(body.shiftLabel, 40);
    const summary = text(body.summary, 2000);
    const client = await pool.connect();
    const id = randomUUID();
    try {
      if (!shiftLabel) throw new RequestError(400, "Name the shift you are handing over, for example Night");
      if (shiftLabel.length > 40) throw new RequestError(400, "Keep the shift name to 40 characters");
      if (summary.length > 2000) throw new RequestError(400, "Keep the summary to 2,000 characters");
      const incoming = await assertPerson(pool, facilityId, permission.organization_id, optionalId(body.incomingUserId), "incoming engineer");
      if (incoming === req.userId) throw new RequestError(400, "The incoming engineer must be someone else");
      await client.query("BEGIN");
      // Issue handovers one at a time per facility, so each one's "since" is
      // the handover before it.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('wattr-handover:' || $1))", [facilityId]);
      const contents = await currentHandoverContents(client, facilityId);
      await client.query(
        `INSERT INTO shift_handovers (id, facility_id, shift_label, summary, author_user_id, incoming_user_id, contents, issued_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
        [id, facilityId, shiftLabel, summary, req.userId, incoming, JSON.stringify(contents), contents.generatedAt],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
      return fail(res, error);
    }
    client.release();
    res.status(201).json(await getHandover(pool, facilityId, id));
  });

  app.post("/api/facilities/:facilityId/handovers/:handoverId/acknowledge", requireAuth, async (req: HandoverRequest, res: Response) => {
    const context = await writer(req, res);
    if (!context) return;
    const { facilityId } = context;
    const handoverId = String(req.params.handoverId);
    const handover = UUID.test(handoverId) ? await getHandover(pool, facilityId, handoverId) : undefined;
    if (!handover) return res.status(404).json({ error: "Handover not found" });
    if (handover.author_user_id === req.userId) {
      return res.status(409).json({ error: "The outgoing engineer cannot acknowledge their own handover" });
    }
    if (handover.incoming_user_id && handover.incoming_user_id !== req.userId) {
      return res.status(409).json({ error: `This handover is addressed to ${handover.incoming_name ?? "another engineer"}` });
    }
    const note = text(req.body?.note, 1000);
    if (note.length > 1000) return res.status(400).json({ error: "Keep the note to 1,000 characters" });
    const updated = await pool.query(
      `UPDATE shift_handovers
       SET acknowledged_by = $3, acknowledged_at = now(), acknowledgement_note = $4
       WHERE id = $1 AND facility_id = $2 AND acknowledged_at IS NULL
       RETURNING id`,
      [handoverId, facilityId, req.userId, note],
    );
    if (!updated.rowCount) return res.status(409).json({ error: "This handover is already acknowledged" });
    res.json(await getHandover(pool, facilityId, handoverId));
  });
}

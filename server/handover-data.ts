/**
 * Database reads for shift handover. Callers authorize the facility first;
 * nothing here checks permissions.
 */
import type pg from "pg";
import {
  buildHandoverContents,
  type ActionPriority,
  type ActionStatus,
  type DecisionInput,
  type HandoverContents,
  type IncidentInput,
  type OpenActionInput,
} from "../src/lib/handover/handover";
import { listTickets } from "./ticket-data";

export type Db = Pick<pg.Pool, "query"> | pg.PoolClient;

/**
 * Every signed-in user starts as "Wattr User", so that name alone cannot tell
 * two people apart in a handover. Fall back to a short id suffix instead.
 */
export const personName = (alias: string) =>
  `CASE WHEN ${alias}.id IS NULL THEN NULL
        WHEN ${alias}.display_name IS NULL OR ${alias}.display_name IN ('', 'Wattr User')
          THEN 'User ' || right(${alias}.id, 4)
        ELSE ${alias}.display_name END`;

export type ActionRow = {
  id: string;
  facility_id: string;
  title: string;
  detail: string;
  status: ActionStatus;
  priority: ActionPriority;
  owner_user_id: string | null;
  owner_name: string | null;
  incident_id: string | null;
  recommendation_id: string | null;
  asset_id: string | null;
  created_by: string;
  created_by_name: string | null;
  provenance: "SIMULATED" | "CURATED";
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  last_note: string | null;
  last_actor_name: string | null;
};

const ACTION_SELECT = `
  SELECT a.id, a.facility_id, a.title, a.detail, a.status, a.priority, a.owner_user_id,
         ${personName("o")} AS owner_name, a.incident_id, a.recommendation_id, a.asset_id,
         a.created_by, ${personName("c")} AS created_by_name, a.provenance,
         a.created_at, a.updated_at, a.closed_at,
         last.note AS last_note, last.actor_name AS last_actor_name
  FROM open_actions a
  LEFT JOIN users o ON o.id = a.owner_user_id
  LEFT JOIN users c ON c.id = a.created_by
  LEFT JOIN LATERAL (
    SELECT u.note, ${personName("lu")} AS actor_name
    FROM open_action_updates u LEFT JOIN users lu ON lu.id = u.actor_user_id
    WHERE u.action_id = a.id AND u.note <> ''
    ORDER BY u.created_at DESC, u.id DESC LIMIT 1
  ) last ON true`;

const iso = (value: unknown) => new Date(value as string).toISOString();

function normalizeAction(row: ActionRow): ActionRow {
  return {
    ...row,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    closed_at: row.closed_at ? iso(row.closed_at) : null,
  };
}

export async function listActions(db: Db, facilityId: string, status: ActionStatus | "ALL" = "OPEN") {
  const result = await db.query(
    `${ACTION_SELECT}
     WHERE a.facility_id = $1 AND ($2 = 'ALL' OR a.status = $2)
     ORDER BY (a.priority = 'URGENT') DESC, a.created_at, a.id`,
    [facilityId, status],
  );
  return (result.rows as ActionRow[]).map(normalizeAction);
}

export async function getAction(db: Db, facilityId: string, actionId: string) {
  const result = await db.query(`${ACTION_SELECT} WHERE a.facility_id = $1 AND a.id = $2`, [facilityId, actionId]);
  return result.rows[0] ? normalizeAction(result.rows[0] as ActionRow) : undefined;
}

/** Open actions owned by one user in the facilities they may view. */
export async function actionsOwnedBy(db: Db, userId: string, facilityIds: string[]) {
  if (!facilityIds.length) return [];
  const result = await db.query(
    `${ACTION_SELECT}
     WHERE a.owner_user_id = $1 AND a.status = 'OPEN' AND a.facility_id = ANY($2::text[])
     ORDER BY (a.priority = 'URGENT') DESC, a.created_at, a.id`,
    [userId, facilityIds],
  );
  return (result.rows as ActionRow[]).map(normalizeAction);
}

export async function actionHistory(db: Db, actionId: string) {
  const result = await db.query(
    `SELECT u.id::text AS id, u.kind, u.note, u.from_status, u.to_status,
            u.from_owner_user_id, u.to_owner_user_id, u.created_at,
            ${personName("a")} AS actor_name,
            ${personName("fo")} AS from_owner_name, ${personName("t")} AS to_owner_name
     FROM open_action_updates u
     LEFT JOIN users a ON a.id = u.actor_user_id
     LEFT JOIN users fo ON fo.id = u.from_owner_user_id
     LEFT JOIN users t ON t.id = u.to_owner_user_id
     WHERE u.action_id = $1
     ORDER BY u.created_at, u.id`,
    [actionId],
  );
  return result.rows.map((row) => ({ ...row, created_at: iso(row.created_at) }));
}

export type HandoverRow = {
  id: string;
  facility_id: string;
  shift_label: string;
  summary: string;
  author_user_id: string;
  author_name: string | null;
  incoming_user_id: string | null;
  incoming_name: string | null;
  contents: HandoverContents;
  provenance: "SIMULATED" | "CURATED";
  issued_at: string;
  acknowledged_by: string | null;
  acknowledged_by_name: string | null;
  acknowledged_at: string | null;
  acknowledgement_note: string;
};

const HANDOVER_SELECT = `
  SELECT h.id, h.facility_id, h.shift_label, h.summary, h.author_user_id, ${personName("au")} AS author_name,
         h.incoming_user_id, ${personName("iu")} AS incoming_name, h.contents, h.provenance, h.issued_at,
         h.acknowledged_by, ${personName("ak")} AS acknowledged_by_name, h.acknowledged_at, h.acknowledgement_note
  FROM shift_handovers h
  LEFT JOIN users au ON au.id = h.author_user_id
  LEFT JOIN users iu ON iu.id = h.incoming_user_id
  LEFT JOIN users ak ON ak.id = h.acknowledged_by`;

function normalizeHandover(row: HandoverRow): HandoverRow {
  return { ...row, issued_at: iso(row.issued_at), acknowledged_at: row.acknowledged_at ? iso(row.acknowledged_at) : null };
}

export async function listHandovers(db: Db, facilityId: string, limit = 10) {
  const result = await db.query(
    `${HANDOVER_SELECT} WHERE h.facility_id = $1 ORDER BY h.issued_at DESC, h.id LIMIT $2`,
    [facilityId, limit],
  );
  return (result.rows as HandoverRow[]).map(normalizeHandover);
}

export async function getHandover(db: Db, facilityId: string, handoverId: string) {
  const result = await db.query(`${HANDOVER_SELECT} WHERE h.facility_id = $1 AND h.id = $2`, [facilityId, handoverId]);
  return result.rows[0] ? normalizeHandover(result.rows[0] as HandoverRow) : undefined;
}

/** What the next shift would inherit if a handover were issued now. */
export async function currentHandoverContents(db: Db, facilityId: string, at?: Date): Promise<HandoverContents> {
  // Action updates are stamped by the database clock, so "this shift" is
  // measured on the same clock.
  const clock = await db.query(
    "SELECT now() AS now, (SELECT max(issued_at) FROM shift_handovers WHERE facility_id = $1) AS last_issued_at",
    [facilityId],
  );
  const now = at ?? new Date(clock.rows[0].now);
  const since = clock.rows[0].last_issued_at ? iso(clock.rows[0].last_issued_at) : null;
  const [actions, incidents, decisions, tickets] = await Promise.all([
    listActions(db, facilityId, "OPEN"),
    db.query(
      "SELECT id, title, severity FROM incidents WHERE facility_id = $1 AND status = 'OPEN' ORDER BY id",
      [facilityId],
    ),
    // Without an earlier handover, the last twelve hours stand in for "this shift".
    db.query(
      `SELECT d.id::text AS id, d.recommendation_id, d.decision, d.created_at, ${personName("u")} AS actor_name
       FROM operator_decisions d LEFT JOIN users u ON u.id = d.user_id
       WHERE d.facility_id = $1 AND d.created_at > COALESCE($2::timestamptz, $3::timestamptz - interval '12 hours')
       ORDER BY d.created_at, d.id`,
      [facilityId, since, now.toISOString()],
    ),
    listTickets(db, facilityId, { openOnly: true, limit: 200 }),
  ]);
  return buildHandoverContents({
    facilityId,
    generatedAt: now.toISOString(),
    since,
    actions: actions.map((row): OpenActionInput => ({
      id: row.id,
      title: row.title,
      priority: row.priority,
      ownerUserId: row.owner_user_id,
      ownerName: row.owner_name,
      incidentId: row.incident_id,
      recommendationId: row.recommendation_id,
      assetId: row.asset_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastNote: row.last_note,
      lastActorName: row.last_actor_name,
    })),
    incidents: incidents.rows as IncidentInput[],
    decisions: decisions.rows.map((row): DecisionInput => ({
      id: row.id,
      recommendationId: row.recommendation_id,
      decision: row.decision,
      actorName: row.actor_name,
      createdAt: iso(row.created_at),
    })),
    tickets: tickets.map((row) => ({
      id: row.id,
      number: Number(row.number),
      title: row.title,
      type: row.type,
      severity: row.severity === null ? null : Number(row.severity) as 1 | 2 | 3,
      status: row.status,
      ownerUserId: row.owner_user_id,
      ownerName: row.owner_name,
      dueAt: iso(row.due_at),
    })),
  });
}

/** People who can view the facility: the choices for an owner or incoming engineer. */
export async function facilityPeople(db: Db, facilityId: string, organizationId: string) {
  const result = await db.query(
    `SELECT u.id, ${personName("u")} AS name, m.role
     FROM facility_permissions p
     JOIN users u ON u.id = p.user_id
     JOIN memberships m ON m.user_id = u.id AND m.organization_id = $2
     WHERE p.facility_id = $1 AND p.can_view = true
     ORDER BY name, u.id
     LIMIT 200`,
    [facilityId, organizationId],
  );
  return result.rows as Array<{ id: string; name: string; role: string }>;
}

/**
 * Demonstration shift handover for SFO-01: a night shift handing over to the
 * day shift, with open actions that show each kind of gap. Seeded once, only
 * into a facility that has no handover records yet, and marked SIMULATED so
 * the interface can label it as demo data.
 */
import type pg from "pg";
import { buildHandoverContents } from "../src/lib/handover/handover";

const FACILITY_ID = "sfo-01";
export const DEMO_NIGHT_LEAD = "demo-night-lead";
export const DEMO_FACILITIES_TECH = "demo-facilities-tech";
export const DEMO_HANDOVER_ID = "6f1d2c3b-0000-4000-8000-000000000001";
const ACTION_IDS = [
  "6f1d2c3b-0000-4000-8000-000000000011",
  "6f1d2c3b-0000-4000-8000-000000000012",
  "6f1d2c3b-0000-4000-8000-000000000013",
];

const minutesAgo = (now: Date, minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();

/** With `force`, seeds even when people have entered handover records of their own. */
export async function seedDemoHandover(client: pg.PoolClient, options: { now?: Date; force?: boolean } = {}) {
  const now = options.now ?? new Date();
  const facility = await client.query("SELECT 1 FROM facilities WHERE id = $1", [FACILITY_ID]);
  if (!facility.rowCount) return false;
  const existing = await client.query(
    `SELECT (SELECT count(*) FROM shift_handovers WHERE facility_id = $1)
          + (SELECT count(*) FROM open_actions WHERE facility_id = $1) AS records`,
    [FACILITY_ID],
  );
  if (!options.force && Number(existing.rows[0].records) > 0) return false;

  await client.query(
    `INSERT INTO users (id, display_name) VALUES ($1, 'Priya N. (night lead, demo)'), ($2, 'Marcus T. (facilities, demo)')
     ON CONFLICT (id) DO NOTHING`,
    [DEMO_NIGHT_LEAD, DEMO_FACILITIES_TECH],
  );

  const actions = [
    {
      id: ACTION_IDS[0], priority: "URGENT", owner: DEMO_NIGHT_LEAD, incidentId: "inc-204", assetId: "cdu-03",
      title: "Watch CDU-03 pump response through the morning workload ramp",
      detail: "Flow response lagged the GPU Hall B ramp overnight. Vendor case raised; no on-site visit booked yet.",
      createdAt: minutesAgo(now, 540), updatedAt: minutesAgo(now, 95),
      note: "Lag reproduced at the 05:40 ramp. Vendor asked for pump logs; logs not yet sent.",
    },
    {
      id: ACTION_IDS[1], priority: "ROUTINE", owner: null, incidentId: null, assetId: "rack-b02",
      title: "Check blanking panels on Row 14 after last night's customer install",
      detail: "Customer finished an install at about 03:10. Empty positions were not checked for blanking panels.",
      createdAt: minutesAgo(now, 300), updatedAt: minutesAgo(now, 300),
      note: null,
    },
    {
      id: ACTION_IDS[2], priority: "ROUTINE", owner: DEMO_FACILITIES_TECH, incidentId: null, assetId: "chiller-01",
      title: "Book the Chiller-01 quarterly maintenance window with the OEM",
      detail: "Needs a customer notice at least 72 hours ahead.",
      createdAt: minutesAgo(now, 2880), updatedAt: minutesAgo(now, 1500),
      note: "OEM offered two dates; waiting on the customer notice template.",
    },
  ] as const;

  for (const action of actions) {
    await client.query(
      `INSERT INTO open_actions
         (id, facility_id, title, detail, priority, owner_user_id, incident_id, asset_id, created_by, provenance, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'SIMULATED', $10, $11)`,
      [action.id, FACILITY_ID, action.title, action.detail, action.priority, action.owner, action.incidentId,
        action.assetId, DEMO_NIGHT_LEAD, action.createdAt, action.updatedAt],
    );
    await client.query(
      `INSERT INTO open_action_updates (action_id, facility_id, actor_user_id, kind, note, to_status, to_owner_user_id, created_at)
       VALUES ($1, $2, $3, 'CREATED', $4, 'OPEN', $5, $6)`,
      [action.id, FACILITY_ID, DEMO_NIGHT_LEAD, action.detail, action.owner, action.createdAt],
    );
    if (action.note) {
      await client.query(
        `INSERT INTO open_action_updates (action_id, facility_id, actor_user_id, kind, note, created_at)
         VALUES ($1, $2, $3, 'NOTE', $4, $5)`,
        [action.id, FACILITY_ID, action.owner ?? DEMO_NIGHT_LEAD, action.note, action.updatedAt],
      );
    }
  }

  const names: Record<string, string> = {
    [DEMO_NIGHT_LEAD]: "Priya N. (night lead, demo)",
    [DEMO_FACILITIES_TECH]: "Marcus T. (facilities, demo)",
  };
  const incidents = await client.query(
    "SELECT id, title, severity FROM incidents WHERE facility_id = $1 AND status = 'OPEN' ORDER BY id",
    [FACILITY_ID],
  );
  const issuedAt = minutesAgo(now, 20);
  const contents = buildHandoverContents({
    facilityId: FACILITY_ID,
    generatedAt: issuedAt,
    since: null,
    actions: actions.map((action) => ({
      id: action.id,
      title: action.title,
      priority: action.priority,
      ownerUserId: action.owner,
      ownerName: action.owner ? names[action.owner] : null,
      incidentId: action.incidentId,
      recommendationId: null,
      assetId: action.assetId,
      createdAt: action.createdAt,
      updatedAt: action.updatedAt,
      lastNote: action.note ?? action.detail,
      lastActorName: action.owner ? names[action.owner] : names[DEMO_NIGHT_LEAD],
    })),
    incidents: incidents.rows,
    decisions: [],
  });
  await client.query(
    `INSERT INTO shift_handovers (id, facility_id, shift_label, summary, author_user_id, contents, provenance, issued_at)
     VALUES ($1, $2, 'Night', $3, $4, $5::jsonb, 'SIMULATED', $6)`,
    [
      DEMO_HANDOVER_ID, FACILITY_ID,
      "Quiet apart from CDU-03. It is the one to watch when the training ramp starts. Row 14 still needs someone to walk it.",
      DEMO_NIGHT_LEAD, JSON.stringify(contents), issuedAt,
    ],
  );
  return true;
}

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import pg from "pg";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");

const schema = `release_clean_${randomUUID().replace(/-/g, "")}`;
const adminPool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await adminPool.query(`CREATE SCHEMA "${schema}"`);
const isolatedUrl = new URL(process.env.DATABASE_URL);
isolatedUrl.searchParams.set("options", `-c search_path=${schema},public`);
const setup = spawnSync("node_modules/.bin/tsx", ["scripts/setup-database.ts"], {
  env: { ...process.env, DATABASE_URL: isolatedUrl.toString() },
  encoding: "utf8",
});
if (setup.status !== 0) {
  await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await adminPool.end();
  throw new Error(`Clean bootstrap failed:\n${setup.stdout}\n${setup.stderr}`);
}

const pool = new pg.Pool({ connectionString: isolatedUrl.toString() });
const client = await pool.connect();
try {
  const counts = await client.query(`
    SELECT
      (SELECT count(*)::int FROM organizations) AS organizations,
      (SELECT count(*)::int FROM facilities) AS facilities,
      (SELECT count(*)::int FROM model_versions) AS models,
      (SELECT count(*)::int FROM scenarios) AS scenarios,
      (SELECT count(*)::int FROM assets) AS assets,
      (SELECT count(*)::int FROM incidents) AS incidents,
      (SELECT count(*)::int FROM recommendations) AS recommendations,
      (SELECT count(*)::int FROM replay_checkpoints) AS checkpoints,
      (SELECT count(*)::int FROM forecasts) AS forecasts,
      (SELECT count(*)::int FROM schema_migrations) AS migrations
  `);
  assert.deepEqual(counts.rows[0], {
    organizations: 1,
    facilities: 1,
    models: 1,
    scenarios: 1,
    assets: 8,
    incidents: 1,
    recommendations: 1,
    checkpoints: 4,
    forecasts: 4,
    migrations: 19,
  });

  const triggers = await client.query(`
    SELECT tgname
    FROM pg_trigger
    WHERE tgrelid IN ('administrative_audit_records'::regclass, 'audit_records'::regclass,
                      'operator_decisions'::regclass)
      AND NOT tgisinternal
    ORDER BY tgname
  `);
  assert.deepEqual(
    triggers.rows.map((row) => row.tgname),
    [
      "administrative_audit_records_immutable",
      "audit_records_immutable",
      "audit_records_no_truncate",
      "operator_decisions_immutable",
      "operator_decisions_no_truncate",
    ],
  );

  const handoverTriggers = await client.query(`
    SELECT tgname FROM pg_trigger
    WHERE tgrelid IN ('open_action_updates'::regclass, 'shift_handovers'::regclass) AND NOT tgisinternal
    ORDER BY tgname
  `);
  assert.deepEqual(handoverTriggers.rows.map((row) => row.tgname), [
    "open_action_updates_immutable",
    "open_action_updates_no_truncate",
    "shift_handovers_guard",
    "shift_handovers_no_truncate",
  ]);
  const demoHandover = await client.query(`
    SELECT (SELECT count(*)::int FROM shift_handovers WHERE provenance = 'SIMULATED') AS handovers,
           (SELECT count(*)::int FROM open_actions WHERE provenance = 'SIMULATED' AND status = 'OPEN') AS actions
  `);
  assert.deepEqual(demoHandover.rows[0], { handovers: 1, actions: 3 }, "a clean install seeds one demo handover");

  const messagingTriggers = await client.query(`
    SELECT tgname FROM pg_trigger
    WHERE tgrelid IN ('messages'::regclass, 'messaging_audit_records'::regclass) AND NOT tgisinternal
    ORDER BY tgname
  `);
  assert.deepEqual(messagingTriggers.rows.map((row) => row.tgname), [
    "messages_immutable",
    "messages_no_truncate",
    "messaging_audit_immutable",
    "messaging_audit_no_truncate",
  ]);
  const demoMessaging = await client.query(`
    SELECT (SELECT count(*)::int FROM conversations) AS conversations,
           (SELECT count(*)::int FROM messages) AS messages,
           (SELECT count(*)::int FROM conversation_members WHERE member_kind = 'GUEST') AS guests
  `);
  assert.deepEqual(demoMessaging.rows[0], { conversations: 5, messages: 7, guests: 2 }, "a clean install seeds the demo channel, guest thread and ticket threads");

  const ticketTriggers = await client.query(`
    SELECT tgname FROM pg_trigger WHERE tgrelid = 'ticket_events'::regclass AND NOT tgisinternal ORDER BY tgname
  `);
  assert.deepEqual(ticketTriggers.rows.map((row) => row.tgname), ["ticket_events_immutable", "ticket_events_no_truncate"]);
  const demoTickets = await client.query(`
    SELECT (SELECT count(*)::int FROM tickets WHERE provenance = 'SIMULATED') AS tickets,
           (SELECT count(*)::int FROM tickets WHERE source_message_id IS NOT NULL) AS from_messages,
           (SELECT count(*)::int FROM conversations WHERE record_kind = 'TICKET') AS threads
  `);
  assert.deepEqual(demoTickets.rows[0], { tickets: 3, from_messages: 2, threads: 3 }, "a clean install seeds three demo tickets, two raised from messages");
} finally {
  client.release();
  await pool.end();
  await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await adminPool.end();
}

console.log("Clean-database schema, seed, foreign-key, and immutability startup checks passed.");
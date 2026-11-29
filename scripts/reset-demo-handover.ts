/**
 * Restores the SFO-01 demonstration handover so it can be acknowledged again
 * in the next demo. Removes only records marked SIMULATED (the seeded demo
 * handover and its actions); handovers and actions people entered are kept.
 *
 *   npm run demo:reset-handover
 */
import pg from "pg";
import { seedDemoHandover } from "../server/handover-seed";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
if (process.env.NODE_ENV === "production") throw new Error("Refusing to reset demo records in production");

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const client = await pool.connect();
try {
  await client.query("BEGIN");
  await client.query("SELECT pg_advisory_xact_lock(hashtext('wattr-handover:sfo-01'))");
  // History rows are immutable; the guard is lifted only inside this
  // transaction and only for the seeded demo records.
  await client.query("ALTER TABLE open_action_updates DISABLE TRIGGER open_action_updates_immutable");
  await client.query("ALTER TABLE shift_handovers DISABLE TRIGGER shift_handovers_guard");
  const updates = await client.query(
    `DELETE FROM open_action_updates
     WHERE action_id IN (SELECT id FROM open_actions WHERE facility_id = 'sfo-01' AND provenance = 'SIMULATED')`,
  );
  const actions = await client.query("DELETE FROM open_actions WHERE facility_id = 'sfo-01' AND provenance = 'SIMULATED'");
  const handovers = await client.query("DELETE FROM shift_handovers WHERE facility_id = 'sfo-01' AND provenance = 'SIMULATED'");
  await client.query("ALTER TABLE shift_handovers ENABLE TRIGGER shift_handovers_guard");
  await client.query("ALTER TABLE open_action_updates ENABLE TRIGGER open_action_updates_immutable");
  const kept = await client.query(
    `SELECT (SELECT count(*)::int FROM shift_handovers WHERE facility_id = 'sfo-01') AS handovers,
            (SELECT count(*)::int FROM open_actions WHERE facility_id = 'sfo-01') AS actions`,
  );
  await seedDemoHandover(client, { force: true });
  await client.query("COMMIT");
  console.log(`Removed ${handovers.rowCount} demo handover(s), ${actions.rowCount} demo action(s) and ${updates.rowCount} history row(s); reseeded the night-shift handover. Kept ${kept.rows[0].handovers} handover(s) and ${kept.rows[0].actions} action(s) that people entered.`);
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  client.release();
  await pool.end();
}

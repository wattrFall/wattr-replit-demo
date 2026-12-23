/**
 * The tester environment's database: sample data only, rebuilt every night.
 *
 * Rebuilding means dropping everything, so a database has to be marked as a
 * tester sandbox first, and only an empty one can be marked. Pointing tester
 * mode at a database with anything in it fails instead of erasing it.
 */
import type pg from "pg";
import { setupDatabase } from "./database-setup";

const LOCK = "SELECT pg_advisory_lock(hashtext('wattr-tester-sandbox'))";
const UNLOCK = "SELECT pg_advisory_unlock(hashtext('wattr-tester-sandbox'))";

async function isSandbox(client: pg.PoolClient) {
  const marker = await client.query("SELECT to_regclass('wattr_sandbox.marker') IS NOT NULL AS marked");
  return Boolean(marker.rows[0].marked);
}

async function locked<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query(LOCK);
    try {
      return await work(client);
    } finally {
      await client.query(UNLOCK);
    }
  } finally {
    client.release();
  }
}

/** Marks an empty database as the sandbox, then creates or updates the schema and sample data. */
export async function prepareSandbox(pool: pg.Pool) {
  await locked(pool, async (client) => {
    if (!await isSandbox(client)) {
      const existing = await client.query(
        `SELECT count(*)::int AS count FROM information_schema.tables
         WHERE table_schema NOT IN ('pg_catalog', 'information_schema') AND table_type = 'BASE TABLE'`,
      );
      if (existing.rows[0].count > 0) {
        throw new Error("Tester mode needs its own empty database. This one already has tables and is not marked as a tester sandbox, so nothing was changed.");
      }
      await client.query("BEGIN");
      try {
        await client.query("CREATE SCHEMA wattr_sandbox");
        await client.query("CREATE TABLE wattr_sandbox.marker (last_reset_at timestamptz NOT NULL DEFAULT now())");
        await client.query("INSERT INTO wattr_sandbox.marker DEFAULT VALUES");
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    await setupDatabase(pool);
  });
}

/** Erases everything testers created and puts the original sample data back. */
export async function resetSandbox(pool: pg.Pool) {
  await locked(pool, async (client) => {
    if (!await isSandbox(client)) throw new Error("Refusing to reset a database that is not a tester sandbox.");
    await client.query("BEGIN");
    try {
      await client.query("DROP SCHEMA public CASCADE");
      await client.query("CREATE SCHEMA public");
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
    await setupDatabase(pool);
    await client.query("UPDATE wattr_sandbox.marker SET last_reset_at = now()");
  });
}

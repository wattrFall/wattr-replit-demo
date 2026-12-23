import pg from "pg";
import { disposableTarget, verifyDisposableTarget, type FixtureProof } from "./disposable-test-db";

export async function openDisposableTestPool() {
  const target = disposableTarget(process.env);
  const pool = new pg.Pool({ connectionString: target.connectionString, connectionTimeoutMillis: 3000 });
  try {
    await verifyDisposableTarget(process.env, async (sql) => {
      const result = await pool.query<FixtureProof>(sql);
      return result.rows[0];
    });
    return pool;
  } catch {
    await pool.end();
    // Do not relay driver errors that may contain connection details.
    throw new Error("Disposable QA fixture could not be verified; no test mutation attempted.");
  }
}

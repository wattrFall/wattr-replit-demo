import type pg from "pg";
import { blockDestructiveQaUntilIsolated } from "./disposable-test-db";

/**
 * Keep the existing test shape, but fail before constructing any database pool.
 * Enabling this requires a reviewed private disposable runner and verified
 * same-client mutations, migrations and child-server connection boundary.
 */
export async function openDisposableTestPool(): Promise<pg.Pool> {
  return blockDestructiveQaUntilIsolated(process.env);
}

/**
 * The server's database connections.
 *
 * Opening one costs about six round trips (network, encryption, sign-in), so a
 * page that refreshes should find its connections still open. The longest gap
 * between refreshes is 15 seconds; pg closes idle connections after 10 unless
 * told otherwise. Four minutes covers every refresh and a short pause, and is
 * less than the five minutes after which Neon suspends an unused database and
 * drops whatever is still connected. Idle connections do not keep it awake.
 */
import pg from "pg";

export const IDLE_CONNECTION_MS = 4 * 60_000;

export function createPool(connectionString = process.env.DATABASE_URL) {
  const pool = new pg.Pool({ connectionString, idleTimeoutMillis: IDLE_CONNECTION_MS, keepAlive: true });
  // The database may close a connection at any time. The pool replaces idle
  // ones, but only listens while they are idle: without a listener of its own,
  // a connection lost in the middle of a transaction would stop the server.
  // The query that was running still fails, and its request answers with an error.
  pool.on("connect", (client) => client.on("error", () => {}));
  pool.on("error", (error) => console.error("An idle database connection closed.", error.message));
  return pool;
}

/** As many queries as the busiest page asks at once. */
const PAGE_CONNECTIONS = 5;

/**
 * Opens a page's connections while the page itself is still on its way, and
 * returns how long one round trip to the database takes, in milliseconds.
 */
export async function warmPool(pool: pg.Pool) {
  await Promise.all(Array.from({ length: PAGE_CONNECTIONS }, () => pool.query("SELECT 1")));
  const started = performance.now();
  await pool.query("SELECT 1");
  return performance.now() - started;
}

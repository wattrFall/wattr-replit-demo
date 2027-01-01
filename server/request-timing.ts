/**
 * Says how long each API answer took and how much of that was the database, in
 * the standard Server-Timing header that browser developer tools display:
 *
 *   Server-Timing: total;dur=41.2, db;dur=35.0;desc="2 trips, 6 queries"
 *
 * "Trips" are database round trips that had to wait for one another, so
 * trips x distance is the least time the answer can take. Numbers only: never a
 * query, a name or an id. Refusals carry no header, because a different count
 * would tell apart a record that does not exist and one the caller may not see.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { NextFunction, Request, Response } from "express";
import type pg from "pg";

type Timing = { started: number; queries: number; trips: number; open: number; busySince: number; busyMs: number };
const current = new AsyncLocalStorage<Timing>();

/** Notes one wait for the database, from now until it settles. */
function track<T>(work: () => Promise<T>, isQuery: boolean): Promise<T> {
  const timing = current.getStore();
  if (!timing) return work();
  // One more than the deepest trip already finished when this one starts.
  const trip = timing.trips + (isQuery ? 1 : 0);
  if (isQuery) timing.queries += 1;
  if (timing.open === 0) timing.busySince = performance.now();
  timing.open += 1;
  const done = () => {
    timing.trips = Math.max(timing.trips, trip);
    timing.open -= 1;
    if (timing.open === 0) timing.busyMs += performance.now() - timing.busySince;
  };
  const result = work();
  result.then(done, done);
  return result;
}

/** Counts what goes through this pool. Queries run exactly as before. */
export function measurePool(pool: pg.Pool) {
  const query = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
  const connect = pool.connect.bind(pool) as (...args: unknown[]) => Promise<pg.PoolClient>;
  const withCallback = (args: unknown[]) => typeof args.at(-1) === "function";
  Object.assign(pool, {
    query: (...args: unknown[]) => withCallback(args) ? query(...args) : track(() => query(...args), true),
    // pool.query borrows its connection with a callback, and is counted above.
    connect: (...args: unknown[]) => withCallback(args) ? connect(...args) : track(() => connect(), false).then((client) => {
      const run = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
      const release = client.release;
      const borrowed = client as unknown as { query?: unknown; release: typeof release };
      borrowed.query = (...values: unknown[]) => withCallback(values) ? run(...values) : track(() => run(...values), true);
      borrowed.release = (error) => { delete borrowed.query; release(error); };
      return client;
    }),
  });
  return pool;
}

export function requestTiming(_req: Request, res: Response, next: NextFunction) {
  const timing: Timing = { started: performance.now(), queries: 0, trips: 0, open: 0, busySince: 0, busyMs: 0 };
  const writeHead = res.writeHead;
  res.writeHead = function (this: Response, ...args: unknown[]) {
    const status = typeof args[0] === "number" ? args[0] : res.statusCode;
    if (status < 400 && !res.headersSent) {
      const now = performance.now();
      const busy = timing.busyMs + (timing.open > 0 ? now - timing.busySince : 0);
      res.setHeader("Server-Timing", `total;dur=${(now - timing.started).toFixed(1)}, db;dur=${busy.toFixed(1)};desc="${timing.trips} trips, ${timing.queries} queries"`);
    }
    return Reflect.apply(writeHead, this, args);
  } as typeof res.writeHead;
  current.run(timing, next);
}

/**
 * Destructive QA may only run against a deliberately marked, local, disposable database.
 * No database connection should be created until target validation succeeds.
 */
export type FixtureEnv = Record<string, string | undefined>;

export function disposableTarget(env: FixtureEnv) {
  const id = env.WATTR_QA_FIXTURE_ID;
  const raw = env.DATABASE_URL;
  const stop = () => new Error("Destructive QA requires a marked disposable local fixture; see docs/disposable-qa.md.");
  if (!id || !/^[a-f0-9]{32}$/.test(id) || !raw) throw stop();
  const name = "wattr_qa_" + id;
  let url: URL;
  try { url = new URL(raw); } catch { throw stop(); }
  // No alternate DNS, UNIX sockets, TLS/config overrides, service files, or search_path fallback.
  if (!["postgres:", "postgresql:"].includes(url.protocol)
      || url.hostname !== "127.0.0.1" || !url.port
      || Number(url.port) < 1024 || Number(url.port) > 65535
      || url.username !== name || url.pathname !== "/" + name
      || !/^[a-f0-9]{64}$/.test(url.password) || url.search || url.hash) {
    throw stop();
  }
  // node-postgres considers PG* environment defaults (including TLS/options). Reject rather
  // than letting an inherited environment redirect the connection or search path.
  if (Object.entries(env).some(([key, value]) => /^PG[A-Z0-9_]+$/.test(key) && value)) throw stop();
  return { connectionString: raw, name, id };
}

export type FixtureProof = {
  database: string;
  role: string;
  fixture_id: string | null;
};

export const fixtureProofSql = `SELECT current_database() AS database, current_user AS role,
  current_setting('wattr.qa_fixture_id', true) AS fixture_id`;

export async function verifyDisposableTarget(
  env: FixtureEnv,
  readProof: (sql: string) => Promise<FixtureProof | undefined>,
) {
  const target = disposableTarget(env);
  const proof = await readProof(fixtureProofSql);
  if (!proof || proof.database !== target.name || proof.role !== target.name || proof.fixture_id !== target.id) {
    throw new Error("Disposable QA database identity or fixture marker did not match; refusing to mutate it.");
  }
  return target;
}

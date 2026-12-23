import assert from "node:assert/strict";
import { test } from "node:test";
import { openDisposableTestPool } from "./disposable-test-pool";
import { blockDestructiveQaUntilIsolated, disposableTarget, fixtureProofSql, verifyDisposableTarget } from "./disposable-test-db";

const id = "a".repeat(32);
const name = "wattr_qa_" + id;
const good = { DATABASE_URL: `postgresql://${name}:${"b".repeat(64)}@127.0.0.1:54321/${name}`, WATTR_QA_FIXTURE_ID: id };
const validProof = { database: name, role: name, fixture_id: id };

test("strict local target succeeds only on the complete fixture identity", () => {
  assert.deepEqual(disposableTarget(good), { connectionString: good.DATABASE_URL, name, id });
});
test("rejects missing lease and remote, ordinary, redirected, or non-random targets before any query", async () => {
  const bad = [
    {}, { ...good, WATTR_QA_FIXTURE_ID: undefined }, { ...good, WATTR_QA_FIXTURE_ID: "demo" },
    { ...good, DATABASE_URL: good.DATABASE_URL.replace("127.0.0.1", "db.example") },
    { ...good, DATABASE_URL: good.DATABASE_URL.replace("127.0.0.1", "localhost") },
    { ...good, DATABASE_URL: good.DATABASE_URL.replace("54321", "80") },
    { ...good, DATABASE_URL: good.DATABASE_URL.replace("/" + name, "/postgres") },
    { ...good, DATABASE_URL: good.DATABASE_URL.replace(name + ":", "postgres:") },
    { ...good, DATABASE_URL: good.DATABASE_URL.replace("b".repeat(64), "password") },
    { ...good, DATABASE_URL: good.DATABASE_URL + "?options=-c%20search_path%3Dpublic" },
    { ...good, DATABASE_URL: good.DATABASE_URL + "#other" },
    { ...good, DATABASE_URL: good.DATABASE_URL + "?" },
    { ...good, DATABASE_URL: good.DATABASE_URL + "#" },
    { ...good, DATABASE_URL: " " + good.DATABASE_URL },
    { ...good, DATABASE_URL: good.DATABASE_URL + "\n" },
    { ...good, DATABASE_URL: good.DATABASE_URL.replace("127.0.0.1", "127.0.0.\t1") },
    { ...good, DATABASE_URL: good.DATABASE_URL.replace("54321", "054321") },
    { ...good, PGOPTIONS: "-c search_path=public" },
    { ...good, PGHOST: "db.example" },
    { ...good, PGSERVICE: "prod" },
    { ...good, PGSSLMODE: "require" },
  ];
  for (const env of bad) {
    let reads = 0;
    await assert.rejects(verifyDisposableTarget(env, async () => { reads += 1; return validProof; }));
    assert.equal(reads, 0);
  }
});
test("only exact marked database and role pass a read-only identity query", async () => {
  let reads = 0;
  assert.deepEqual(await verifyDisposableTarget(good, async (sql) => {
    reads += 1;
    assert.equal(sql, fixtureProofSql);
    return validProof;
  }), { connectionString: good.DATABASE_URL, name, id });
  assert.equal(reads, 1);
  for (const proof of [undefined, { ...validProof, fixture_id: null }, { ...validProof, fixture_id: "c".repeat(32) },
    { ...validProof, database: "postgres" }, { ...validProof, role: "postgres" }]) {
    await assert.rejects(verifyDisposableTarget(good, async () => proof));
  }
});
test("unreachable proof fails closed without logging credentials", async () => {
  await assert.rejects(verifyDisposableTarget(good, async () => { throw new Error("unreachable"); }));
  assert.throws(() => disposableTarget({ ...good, DATABASE_URL: "not-a-url" }), (error: unknown) => {
    return error instanceof Error && !error.message.includes("not-a-url");
  });
});

test("even a canonical fixture descriptor cannot enable the destructive QA path", () => {
  assert.throws(() => blockDestructiveQaUntilIsolated(good), /disabled until the isolated database runner/);
  assert.throws(() => blockDestructiveQaUntilIsolated({}), /marked disposable local fixture/);
});

test("actual direct-test pool entry blocks even a valid target before construction", async () => {
  const previousLease = process.env.WATTR_QA_FIXTURE_ID;
  const previousUrl = process.env.DATABASE_URL;
  // The helper cannot open a DB: its only statement calls the unconditional blocker.
  try {
    process.env.WATTR_QA_FIXTURE_ID = good.WATTR_QA_FIXTURE_ID;
    process.env.DATABASE_URL = good.DATABASE_URL;
    await assert.rejects(openDisposableTestPool(), /disabled until the isolated database runner/);
  } finally {
    if (previousLease === undefined) delete process.env.WATTR_QA_FIXTURE_ID;
    else process.env.WATTR_QA_FIXTURE_ID = previousLease;
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
  }
});

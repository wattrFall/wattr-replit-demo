import { openDisposableTestPool } from "./disposable-test-pool";

const pool = await openDisposableTestPool();
await pool.end();
console.log("Disposable QA fixture identity verified.");

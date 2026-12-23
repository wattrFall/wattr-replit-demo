import pg from "pg";
import { setupDatabase } from "../server/database-setup";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required to provision the Wattr schema.");
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
try {
  await setupDatabase(pool);
} finally {
  await pool.end();
}

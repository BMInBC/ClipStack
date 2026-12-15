import pg from "pg";
import { APP_SCHEMA_MIGRATION_SQL } from "@clipstack/shared";

const { Pool } = pg;

export const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ||
    "postgresql://clipstack:clipstack@localhost:5432/clipstack",
  max: 10,
  idleTimeoutMillis: 20_000,
  connectionTimeoutMillis: 15_000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
});

pool.on("error", (err) => {
  console.error("[worker:db] Idle Postgres client error:", err.message);
});

let workerSchemaPromise: Promise<void> | null = null;

export async function ensureWorkerSchema(): Promise<void> {
  if (!workerSchemaPromise) {
    workerSchemaPromise = pool
      .query(APP_SCHEMA_MIGRATION_SQL)
      .then(() => undefined)
      .catch((err) => {
        workerSchemaPromise = null;
        throw err;
      });
  }
  return workerSchemaPromise;
}

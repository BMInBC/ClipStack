import pg from "pg";
import { APP_SCHEMA_MIGRATION_SQL } from "@clipstack/shared";

const { Pool } = pg;

export const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ||
    "postgresql://clipstack:clipstack@localhost:5432/clipstack",
  max: 10,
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

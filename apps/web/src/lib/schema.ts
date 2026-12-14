import { APP_SCHEMA_MIGRATION_SQL } from "@clipstack/shared";
import { pool } from "@/lib/db";

let schemaReadyPromise: Promise<void> | null = null;

export async function ensureAppSchema(): Promise<void> {
  if (!schemaReadyPromise) {
    schemaReadyPromise = pool
      .query(APP_SCHEMA_MIGRATION_SQL)
      .then(() => undefined)
      .catch((err) => {
        schemaReadyPromise = null;
        throw err;
      });
  }
  return schemaReadyPromise;
}

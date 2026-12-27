import { getDb, COLLECTIONS } from "@clipstack/shared/firestore";

export { COLLECTIONS };
export const db = getDb();

/**
 * Firestore is schemaless — kept as a no-op so call sites remain minimal and
 * explicit during the transition from Postgres.
 */
export async function ensureWorkerSchema(): Promise<void> {
  return undefined;
}

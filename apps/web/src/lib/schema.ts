/**
 * Firestore is schemaless — kept as a no-op so route handlers stay clean
 * without running cold-start SQL DDL migrations.
 */
export async function ensureAppSchema(): Promise<void> {
  return undefined;
}

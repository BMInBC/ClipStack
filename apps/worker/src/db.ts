import pg from "pg";
import { APP_SCHEMA_MIGRATION_SQL } from "@clipstack/shared";

const { Pool } = pg;

const TRANSIENT_DB_CODES = new Set([
  "57P01",
  "57P02",
  "57P03",
  "08000",
  "08003",
  "08006",
  "08001",
]);

function isTransientDbError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
  if (TRANSIENT_DB_CODES.has(code)) return true;
  const message =
    err instanceof Error
      ? err.message
      : "message" in err
        ? String((err as { message?: unknown }).message ?? "")
        : "";
  return /connection terminated|connection timeout|timeout expired|econnreset|etimedout|epipe|server closed the connection|socket hang up/i.test(
    message,
  );
}

async function withTransientDbRetry<T>(fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || !isTransientDbError(err)) {
        throw err;
      }
      const delayMs = 1000 * attempt;
      console.warn(
        `[worker:db] Transient database error (attempt ${attempt}/${maxAttempts}), retrying in ${delayMs}ms:`,
        err instanceof Error ? err.message : String(err),
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr;
}

const WORKER_POOL_MAX = Math.max(
  1,
  Number.parseInt(process.env.PG_POOL_MAX || "5", 10) || 5,
);

export const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ||
    "postgresql://clipstack:clipstack@localhost:5432/clipstack",
  max: WORKER_POOL_MAX,
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: 30_000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
});

const rawQuery = pool.query.bind(pool) as (...args: unknown[]) => unknown;
pool.query = ((...args: unknown[]) => {
  const lastArg = args[args.length - 1];
  if (typeof lastArg === "function") {
    return rawQuery(...args);
  }
  return withTransientDbRetry(() => Promise.resolve(rawQuery(...args)));
}) as typeof pool.query;

const rawConnect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
pool.connect = ((...args: unknown[]) => {
  const lastArg = args[args.length - 1];
  if (typeof lastArg === "function") {
    return rawConnect(...args);
  }
  return withTransientDbRetry(() => Promise.resolve(rawConnect(...args)));
}) as typeof pool.connect;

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

import pg from "pg";

const { Pool } = pg;

const globalForPg = globalThis as unknown as { clipstackPool?: pg.Pool };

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
      await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
    }
  }
  throw lastErr;
}

const rawPool =
  globalForPg.clipstackPool ??
  new Pool({
    connectionString:
      process.env.DATABASE_URL ||
      "postgresql://clipstack:clipstack@localhost:5432/clipstack",
    max: 15,
    idleTimeoutMillis: 20_000,
    connectionTimeoutMillis: 25_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  });

if (!(rawPool as unknown as { __clipstackRetryWrapped?: boolean }).__clipstackRetryWrapped) {
  const rawQuery = rawPool.query.bind(rawPool) as (...args: unknown[]) => unknown;
  rawPool.query = ((...args: unknown[]) => {
    const lastArg = args[args.length - 1];
    if (typeof lastArg === "function") return rawQuery(...args);
    return withTransientDbRetry(() => Promise.resolve(rawQuery(...args)));
  }) as typeof rawPool.query;
  (rawPool as unknown as { __clipstackRetryWrapped?: boolean }).__clipstackRetryWrapped = true;
}

export const pool = rawPool;

pool.on("error", (err) => {
  console.error("[web:db] Idle Postgres client error:", err.message);
});

if (process.env.NODE_ENV !== "production") {
  globalForPg.clipstackPool = pool;
}

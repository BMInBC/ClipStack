import pg from "pg";

const { Pool } = pg;

const globalForPg = globalThis as unknown as { clipstackPool?: pg.Pool };

export const pool =
  globalForPg.clipstackPool ??
  new Pool({
    connectionString:
      process.env.DATABASE_URL ||
      "postgresql://clipstack:clipstack@localhost:5432/clipstack",
    max: 15,
    idleTimeoutMillis: 20_000,
    connectionTimeoutMillis: 15_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  });

pool.on("error", (err) => {
  console.error("[web:db] Idle Postgres client error:", err.message);
});

if (process.env.NODE_ENV !== "production") {
  globalForPg.clipstackPool = pool;
}

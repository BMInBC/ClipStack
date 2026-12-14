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
  });

if (process.env.NODE_ENV !== "production") {
  globalForPg.clipstackPool = pool;
}

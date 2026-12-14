import dotenv from "dotenv";
dotenv.config({ override: true });
import { pool } from "./db.js";
import { processCleanupExpiredMediaJob } from "./processors/cleanup-media.js";

const dryRun = process.argv.includes("--dry-run");

processCleanupExpiredMediaJob({ dryRun })
  .then((result) => {
    console.log(JSON.stringify(result, null, 2));
  })
  .catch((err) => {
    console.error("[cleanup-media-cli] error:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });

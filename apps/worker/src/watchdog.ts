import { readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ensureWorkerSchema, pool } from "./db.js";
import { mediaFastQueue, publishProjectEvent } from "./redis.js";

const WATCHDOG_INTERVAL_MS = Number.parseInt(
  process.env.PROJECT_WATCHDOG_INTERVAL_MS || "60000",
  10,
);
const ACTIVE_JOB_STALL_MS = Number.parseInt(
  process.env.PROJECT_STALL_ACTIVE_JOB_MS || String(15 * 60 * 1000),
  10,
);
const NO_JOB_STALL_MS = Number.parseInt(
  process.env.PROJECT_STALL_NO_JOB_MS || String(5 * 60 * 1000),
  10,
);
const STALE_WORK_DIR_MS = Number.parseInt(
  process.env.WORKDIR_CLEANUP_AGE_MS || String(6 * 60 * 60 * 1000),
  10,
);
const TRACKED_JOB_NAMES = new Set(["ingest", "transcribe", "analyze"]);

interface QueueJobLike {
  name?: string;
  data?: unknown;
}

function getProjectId(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const id = (data as { projectId?: unknown }).projectId;
  return typeof id === "string" ? id : null;
}

async function cleanupStaleWorkDirs(): Promise<void> {
  const root = path.join(os.tmpdir(), "jobs");
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return;
  }
  const now = Date.now();
  for (const entry of entries) {
    const fullPath = path.join(root, entry);
    try {
      const info = await stat(fullPath);
      if (now - info.mtimeMs > STALE_WORK_DIR_MS) {
        await rm(fullPath, { recursive: true, force: true });
      }
    } catch {
      // best effort cleanup
    }
  }
}

async function failStalledProject(
  projectId: string,
  expectedStatus: string,
  reason: string,
): Promise<void> {
  const message =
    "Processing stopped unexpectedly before finishing. Your video is saved — click Try again to restart.";
  const res = await pool.query<{ id: string }>(
    `UPDATE projects
     SET status = 'failed',
         error_message = $3,
         progress_percent = NULL,
         progress_label = NULL,
         updated_at = NOW()
     WHERE id = $1 AND status = $2
     RETURNING id`,
    [projectId, expectedStatus, message],
  );
  if (res.rowCount) {
    console.warn(
      `[worker:watchdog] Marked stalled project ${projectId} (${expectedStatus}) failed: ${reason}`,
    );
    await publishProjectEvent({
      type: "project.status",
      projectId,
      status: "failed",
      errorMessage: message,
      timestamp: new Date().toISOString(),
    }).catch(() => {});
  }
}

async function sweepStalledProjects(): Promise<void> {
  const activeJobs = new Map<string, number>();
  const queuedJobs = new Set<string>();
  try {
    const jobs = (await mediaFastQueue.getJobs(
      ["active", "waiting", "delayed", "prioritized"],
      0,
      500,
    )) as unknown as QueueJobLike[];
    for (const job of jobs) {
      if (!job?.name || !TRACKED_JOB_NAMES.has(job.name)) continue;
      const projectId = getProjectId(job.data);
      if (!projectId) continue;
      // "active" jobs in getJobs are not distinguished by state here; treat any
      // entry as queued first, and also mark it present so we never fail a queued job.
      queuedJobs.add(projectId);
    }
  } catch (err) {
    console.warn(
      "[worker:watchdog] Could not inspect media-fast queue:",
      err instanceof Error ? err.message : String(err),
    );
    return;
  }

  // Distinguish active jobs from merely queued jobs so long uploads waiting
  // behind another encode are never failed.
  try {
    const active = (await mediaFastQueue.getActive(0, 500)) as unknown as QueueJobLike[];
    for (const job of active) {
      if (!job?.name || !TRACKED_JOB_NAMES.has(job.name)) continue;
      const projectId = getProjectId(job.data);
      if (projectId) activeJobs.set(projectId, Date.now());
    }
  } catch (err) {
    console.warn(
      "[worker:watchdog] Could not inspect active media-fast jobs:",
      err instanceof Error ? err.message : String(err),
    );
  }

  const stale = await pool.query<{
    id: string;
    status: string;
    stale_ms: string;
  }>(
    `SELECT id, status,
            EXTRACT(EPOCH FROM (NOW() - updated_at)) * 1000 AS stale_ms
     FROM projects
     WHERE status IN ('ingesting', 'transcribing', 'analyzing')
       AND updated_at < NOW() - ($1::double precision * INTERVAL '1 millisecond')
     LIMIT 25`,
    [Math.min(ACTIVE_JOB_STALL_MS, NO_JOB_STALL_MS)],
  );

  for (const row of stale.rows) {
    const staleMs = Number.parseFloat(row.stale_ms) || 0;
    const isActive = activeJobs.has(row.id);
    if (!isActive && queuedJobs.has(row.id)) {
      // Waiting for a worker slot — not stalled.
      continue;
    }
    if (isActive && staleMs < ACTIVE_JOB_STALL_MS) {
      continue;
    }
    if (!isActive && staleMs < NO_JOB_STALL_MS) {
      continue;
    }
    await failStalledProject(
      row.id,
      row.status,
      isActive
        ? `no heartbeat for ${Math.round(staleMs / 1000)}s while job active`
        : `no queue job and no heartbeat for ${Math.round(staleMs / 1000)}s`,
    );
  }
}

export function startProjectWatchdog(): () => void {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await ensureWorkerSchema();
      await sweepStalledProjects();
    } catch (err) {
      console.warn(
        "[worker:watchdog] sweep failed:",
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      running = false;
    }
  };

  void cleanupStaleWorkDirs().catch(() => {});
  console.log(
    `[worker:watchdog] watching processing projects every ${Math.round(WATCHDOG_INTERVAL_MS / 1000)}s`,
  );
  void run();
  const timer = setInterval(() => void run(), WATCHDOG_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

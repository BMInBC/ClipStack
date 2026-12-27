import { randomUUID } from "node:crypto";
import { readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ProjectSseEvent } from "@clipstack/shared";
import { refundProjectAnalysisCredits, type RefundResult } from "./credits.js";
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

export interface QueueJobLike {
  name?: string;
  data?: unknown;
  attemptsMade?: number;
  opts?: { attempts?: number };
  discard?: () => void;
}

export interface WatchdogDeps {
  query?: (
    sql: string,
    values?: unknown[],
  ) => Promise<{ rowCount: number | null; rows: Record<string, unknown>[] }>;
  publish?: (event: ProjectSseEvent) => Promise<void>;
  refund?: (projectId: string) => Promise<RefundResult>;
  getJobs?: (
    types: Array<"active" | "waiting" | "delayed" | "prioritized">,
    start: number,
    end: number,
  ) => Promise<QueueJobLike[]>;
  getActive?: (start: number, end: number) => Promise<QueueJobLike[]>;
  activeJobStallMs?: number;
  noJobStallMs?: number;
}

function getProjectId(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const id = (data as { projectId?: unknown }).projectId;
  return typeof id === "string" ? id : null;
}

function hasRemainingRetries(job: QueueJobLike): boolean {
  const maxAttempts = job.opts?.attempts ?? 1;
  const attemptsMade = job.attemptsMade ?? 0;
  return attemptsMade + 1 < maxAttempts;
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

export async function failStalledProject(
  projectId: string,
  expectedStatus: string,
  reason: string,
  deps?: WatchdogDeps,
): Promise<{ markedFailed: boolean; refunded: number }> {
  const query = deps?.query ?? ((sql, values) => pool.query(sql, values));
  const publish = deps?.publish ?? publishProjectEvent;
  const refund = deps?.refund ?? refundProjectAnalysisCredits;

  const message =
    "Processing stopped unexpectedly before finishing. Your video is saved — click Try again to restart.";
  // Rotate pipeline_run_id atomically so the stalled run is fenced off and
  // cannot save clips or mark the project ready if it wakes up later.
  const fencedRunId = `watchdog-failed-${randomUUID()}`;
  const res = await query(
    `UPDATE projects
     SET status = 'failed',
         error_message = $3,
         progress_percent = NULL,
         progress_label = NULL,
         pipeline_run_id = $4,
         updated_at = NOW()
     WHERE id = $1 AND status = $2
     RETURNING id`,
    [projectId, expectedStatus, message, fencedRunId],
  );
  if ((res.rowCount ?? res.rows.length) === 0) {
    return { markedFailed: false, refunded: 0 };
  }

  console.warn(
    `[worker:watchdog] Marked stalled project ${projectId} (${expectedStatus}) failed: ${reason}`,
  );
  await publish({
    type: "project.status",
    projectId,
    status: "failed",
    errorMessage: message,
    runId: fencedRunId,
    timestamp: new Date().toISOString(),
  }).catch(() => {});

  let refunded = 0;
  if (expectedStatus === "analyzing") {
    try {
      const refundResult = await refund(projectId);
      refunded = refundResult.refunded;
    } catch (refundErr) {
      console.error(
        `[worker:watchdog] Failed to refund analysis credits for project ${projectId}:`,
        refundErr instanceof Error ? refundErr.message : String(refundErr),
      );
    }
  }

  return { markedFailed: true, refunded };
}

export async function sweepStalledProjects(
  deps?: WatchdogDeps,
): Promise<{ failedProjects: string[]; refundedProjects: string[] }> {
  const query = deps?.query ?? ((sql, values) => pool.query(sql, values));
  const getJobs =
    deps?.getJobs ??
    ((types, start, end) =>
      mediaFastQueue.getJobs(types, start, end) as unknown as Promise<
        QueueJobLike[]
      >);
  const getActive =
    deps?.getActive ??
    ((start, end) =>
      mediaFastQueue.getActive(start, end) as unknown as Promise<
        QueueJobLike[]
      >);
  const activeJobStallMs = deps?.activeJobStallMs ?? ACTIVE_JOB_STALL_MS;
  const noJobStallMs = deps?.noJobStallMs ?? NO_JOB_STALL_MS;

  const activeJobs = new Map<string, QueueJobLike>();
  const queuedJobs = new Set<string>();
  const delayedOrWaitingJobs = new Set<string>();
  const failedProjects: string[] = [];
  const refundedProjects: string[] = [];

  try {
    const jobs = await getJobs(
      ["waiting", "delayed", "prioritized"],
      0,
      500,
    );
    for (const job of jobs) {
      if (!job?.name || !TRACKED_JOB_NAMES.has(job.name)) continue;
      const projectId = getProjectId(job.data);
      if (!projectId) continue;
      queuedJobs.add(projectId);
      delayedOrWaitingJobs.add(projectId);
    }
  } catch (err) {
    console.warn(
      "[worker:watchdog] Could not inspect media-fast queue:",
      err instanceof Error ? err.message : String(err),
    );
    return { failedProjects, refundedProjects };
  }

  // Distinguish active jobs from merely queued jobs so long uploads waiting
  // behind another encode are never failed.
  try {
    const active = await getActive(0, 500);
    for (const job of active) {
      if (!job?.name || !TRACKED_JOB_NAMES.has(job.name)) continue;
      const projectId = getProjectId(job.data);
      if (projectId) {
        activeJobs.set(projectId, job);
        queuedJobs.add(projectId);
      }
    }
  } catch (err) {
    console.warn(
      "[worker:watchdog] Could not inspect active media-fast jobs:",
      err instanceof Error ? err.message : String(err),
    );
  }

  const stale = await query(
    `SELECT id, status,
            EXTRACT(EPOCH FROM (NOW() - updated_at)) * 1000 AS stale_ms
     FROM projects
     WHERE status IN ('ingesting', 'transcribing', 'analyzing')
       AND updated_at < NOW() - ($1::double precision * INTERVAL '1 millisecond')
     LIMIT 25`,
    [Math.min(activeJobStallMs, noJobStallMs)],
  );

  for (const rawRow of stale.rows) {
    const row = rawRow as { id: string; status: string; stale_ms: string | number };
    const staleMs =
      typeof row.stale_ms === "number"
        ? row.stale_ms
        : Number.parseFloat(row.stale_ms) || 0;
    const activeJob = activeJobs.get(row.id);
    const isActive = Boolean(activeJob);

    // Never fail or refund a project that is queued or waiting for an automatic retry.
    if (delayedOrWaitingJobs.has(row.id)) {
      continue;
    }
    if (!isActive && queuedJobs.has(row.id)) {
      continue;
    }
    if (isActive && activeJob && hasRemainingRetries(activeJob)) {
      // Automatic BullMQ retry is still available; let the queue retry before failing.
      continue;
    }
    if (isActive && staleMs < activeJobStallMs) {
      continue;
    }
    if (!isActive && staleMs < noJobStallMs) {
      continue;
    }

    if (activeJob && typeof activeJob.discard === "function") {
      try {
        activeJob.discard();
      } catch {
        // best effort
      }
    }

    const result = await failStalledProject(
      row.id,
      row.status,
      isActive
        ? `no heartbeat for ${Math.round(staleMs / 1000)}s while job active`
        : `no queue job and no heartbeat for ${Math.round(staleMs / 1000)}s`,
      deps,
    );
    if (result.markedFailed) {
      failedProjects.push(row.id);
      if (result.refunded > 0) {
        refundedProjects.push(row.id);
      }
    }
  }

  return { failedProjects, refundedProjects };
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

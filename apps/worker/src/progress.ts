import type { ProjectSseEvent, ProjectStatus } from "@clipstack/shared";
import { pool } from "./db.js";
import { publishProjectEvent } from "./redis.js";

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

export interface ProgressDeps {
  query?: (
    sql: string,
    values?: unknown[],
  ) => Promise<{ rowCount: number | null; rows: Record<string, unknown>[] }>;
  publish?: (event: ProjectSseEvent) => Promise<void>;
}

/**
 * Returns true if the given runId is still the active pipeline run for this
 * project (or if no runId / no pipeline_run_id is recorded). Returns false if
 * a newer run has superseded this one, so late work can exit quietly.
 */
export async function isActivePipelineRun(
  projectId: string,
  runId?: string,
  deps?: ProgressDeps,
): Promise<boolean> {
  const query = deps?.query ?? ((sql, values) => pool.query(sql, values));
  const res = await query(
    "SELECT pipeline_run_id FROM projects WHERE id = $1",
    [projectId],
  );
  if (!res.rows[0]) return false;
  const current = res.rows[0].pipeline_run_id;
  if (typeof current === "string" && current.startsWith("watchdog-failed-")) {
    return false;
  }
  if (!runId) return true;
  return current === null || current === undefined || current === runId;
}

/**
 * Persists stage progress (so reloads/SSE reconnects and the watchdog can see
 * real state) and broadcasts it to the studio.
 *
 * When `opts.runId` is provided, updates from an older run are ignored so a
 * late worker cannot overwrite a newer run's status or emit stale SSE events.
 */
export async function reportStageProgress(
  projectId: string,
  status: ProjectStatus,
  percent: number,
  stageLabel: string,
  opts?: { runId?: string; reset?: boolean },
  deps?: ProgressDeps,
): Promise<boolean> {
  const pct = clampPercent(percent);
  const label = stageLabel.slice(0, 200);
  const timestamp = new Date().toISOString();
  const runId = opts?.runId ?? null;
  const query = deps?.query ?? ((sql, values) => pool.query(sql, values));
  const publish = deps?.publish ?? publishProjectEvent;

  let persisted = true;
  try {
    const res = await query(
      `UPDATE projects
       SET status = $2,
           progress_percent = $3,
           progress_label = $4,
           error_message = NULL,
           updated_at = NOW()
       WHERE id = $1
         AND ($5::text IS NULL OR pipeline_run_id IS NULL OR pipeline_run_id = $5)
       RETURNING id`,
      [projectId, status, pct, label, runId],
    );
    if (runId && (res.rowCount ?? res.rows.length) === 0) {
      return false;
    }
  } catch (err) {
    persisted = false;
    console.warn(
      `[worker:progress] Failed to persist progress for ${projectId}:`,
      err instanceof Error ? err.message : String(err),
    );
  }

  if (!persisted && runId) {
    return false;
  }

  await publish({
    type: "project.status",
    projectId,
    status,
    percent: pct,
    stageLabel: label,
    ...(opts?.runId ? { runId: opts.runId } : {}),
    ...(opts?.reset ? { reset: true } : {}),
    timestamp,
  }).catch((err) => {
    console.warn(
      `[worker:progress] Failed to publish progress for ${projectId}:`,
      err instanceof Error ? err.message : String(err),
    );
  });

  return true;
}

export interface ProgressReporter {
  emit: (
    percent: number,
    stageLabel: string,
    opts?: { reset?: boolean },
  ) => Promise<boolean>;
  getState: () => { percent: number; label: string };
  startHeartbeat: (intervalMs?: number) => void;
  stop: () => void;
}

export function createProgressReporter(params: {
  projectId: string;
  status: ProjectStatus;
  runId?: string;
  initialPercent?: number;
  initialLabel?: string;
  deps?: ProgressDeps;
}): ProgressReporter {
  let percent = clampPercent(params.initialPercent ?? 1);
  let label = (params.initialLabel ?? "Starting...").slice(0, 200);
  let lastRealChangeAt = Date.now();
  const maxSilentMs = Number(
    process.env.WORKER_MAX_SILENT_MS || 5 * 60 * 1000,
  );
  let timer: NodeJS.Timeout | null = null;
  const query = params.deps?.query ?? ((sql, values) => pool.query(sql, values));

  const send = async (reset?: boolean) =>
    reportStageProgress(
      params.projectId,
      params.status,
      percent,
      label,
      {
        ...(params.runId ? { runId: params.runId } : {}),
        ...(reset ? { reset: true } : {}),
      },
      params.deps,
    );

  const touchAlive = async () => {
    if (Date.now() - lastRealChangeAt >= maxSilentMs) {
      // Stop touching updated_at if no real progress occurred for maxSilentMs
      // so the watchdog reliably marks stalled projects failed.
      return;
    }
    await query(
      `UPDATE projects
       SET updated_at = NOW()
       WHERE id = $1
         AND status = $2
         AND ($3::text IS NULL OR pipeline_run_id IS NULL OR pipeline_run_id = $3)`,
      [params.projectId, params.status, params.runId ?? null],
    ).catch(() => {});
  };

  return {
    async emit(
      nextPercent: number,
      nextLabel: string,
      opts?: { reset?: boolean },
    ) {
      const nextPct = clampPercent(nextPercent);
      const nextLbl = nextLabel.slice(0, 200);
      if (nextPct !== percent || nextLbl !== label || opts?.reset) {
        lastRealChangeAt = Date.now();
      }
      percent = nextPct;
      label = nextLbl;
      return send(opts?.reset);
    },
    getState() {
      return { percent, label };
    },
    startHeartbeat(intervalMs = Number(process.env.WORKER_HEARTBEAT_MS || 10_000)) {
      if (timer) return;
      const ms = Number.isFinite(intervalMs) && intervalMs >= 1000 ? intervalMs : 10_000;
      timer = setInterval(() => {
        void touchAlive();
      }, ms);
      timer.unref?.();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}

export async function markProjectFailed(
  projectId: string,
  rawMessage: string,
  opts?: { runId?: string },
  deps?: ProgressDeps,
): Promise<boolean> {
  const message = rawMessage.slice(0, 1000);
  const runId = opts?.runId ?? null;
  const query = deps?.query ?? ((sql, values) => pool.query(sql, values));
  const publish = deps?.publish ?? publishProjectEvent;

  try {
    const res = await query(
      `UPDATE projects
       SET status = 'failed',
           error_message = $1,
           progress_percent = NULL,
           progress_label = NULL,
           updated_at = NOW()
       WHERE id = $2
         AND ($3::text IS NULL OR pipeline_run_id IS NULL OR pipeline_run_id = $3)
       RETURNING id`,
      [message, projectId, runId],
    );
    if (runId && (res.rowCount ?? res.rows.length) === 0) {
      return false;
    }
  } catch (err) {
    console.error(
      `[worker:progress] Failed to mark project ${projectId} failed:`,
      err instanceof Error ? err.message : String(err),
    );
    if (runId) return false;
  }

  await publish({
    type: "project.status",
    projectId,
    status: "failed",
    errorMessage: message,
    ...(opts?.runId ? { runId: opts.runId } : {}),
    timestamp: new Date().toISOString(),
  }).catch(() => {});

  return true;
}

export async function markProjectReady(
  projectId: string,
  stageLabel = "All clips ready",
  opts?: { runId?: string },
  deps?: ProgressDeps,
): Promise<boolean> {
  const runId = opts?.runId ?? null;
  const query = deps?.query ?? ((sql, values) => pool.query(sql, values));
  const publish = deps?.publish ?? publishProjectEvent;

  const res = await query(
    `UPDATE projects
     SET status = 'ready',
         error_message = NULL,
         progress_percent = 100,
         progress_label = $1,
         updated_at = NOW()
     WHERE id = $2
       AND ($3::text IS NULL OR pipeline_run_id IS NULL OR pipeline_run_id = $3)
     RETURNING id`,
    [stageLabel, projectId, runId],
  );
  if (runId && (res.rowCount ?? res.rows.length) === 0) {
    return false;
  }

  await publish({
    type: "project.status",
    projectId,
    status: "ready",
    percent: 100,
    stageLabel,
    ...(opts?.runId ? { runId: opts.runId } : {}),
    timestamp: new Date().toISOString(),
  }).catch(() => {});

  return true;
}

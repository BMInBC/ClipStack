import type { ProjectStatus } from "@clipstack/shared";
import { pool } from "./db.js";
import { publishProjectEvent } from "./redis.js";

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/**
 * Persists stage progress (so reloads/SSE reconnects and the watchdog can see
 * real state) and broadcasts it to the studio.
 */
export async function reportStageProgress(
  projectId: string,
  status: ProjectStatus,
  percent: number,
  stageLabel: string,
): Promise<void> {
  const pct = clampPercent(percent);
  const label = stageLabel.slice(0, 200);
  const timestamp = new Date().toISOString();
  await Promise.all([
    pool
      .query(
        `UPDATE projects
         SET status = $2,
             progress_percent = $3,
             progress_label = $4,
             error_message = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [projectId, status, pct, label],
      )
      .catch((err) => {
        console.warn(
          `[worker:progress] Failed to persist progress for ${projectId}:`,
          err instanceof Error ? err.message : String(err),
        );
      }),
    publishProjectEvent({
      type: "project.status",
      projectId,
      status,
      percent: pct,
      stageLabel: label,
      timestamp,
    }).catch((err) => {
      console.warn(
        `[worker:progress] Failed to publish progress for ${projectId}:`,
        err instanceof Error ? err.message : String(err),
      );
    }),
  ]);
}

export interface ProgressReporter {
  emit: (percent: number, stageLabel: string) => Promise<void>;
  getState: () => { percent: number; label: string };
  startHeartbeat: (intervalMs?: number) => void;
  stop: () => void;
}

export function createProgressReporter(params: {
  projectId: string;
  status: ProjectStatus;
  initialPercent?: number;
  initialLabel?: string;
}): ProgressReporter {
  let percent = clampPercent(params.initialPercent ?? 1);
  let label = (params.initialLabel ?? "Starting...").slice(0, 200);
  let lastRealChangeAt = Date.now();
  const maxSilentMs = Number(
    process.env.WORKER_MAX_SILENT_MS || 5 * 60 * 1000,
  );
  let timer: NodeJS.Timeout | null = null;

  const send = async () => {
    await reportStageProgress(params.projectId, params.status, percent, label);
  };

  const touchAlive = async () => {
    if (Date.now() - lastRealChangeAt >= maxSilentMs) {
      // Stop touching updated_at if no real progress occurred for maxSilentMs
      // so the watchdog reliably marks stalled projects failed.
      return;
    }
    await pool
      .query(
        `UPDATE projects
         SET updated_at = NOW()
         WHERE id = $1 AND status = $2`,
        [params.projectId, params.status],
      )
      .catch(() => {});
  };

  return {
    async emit(nextPercent: number, nextLabel: string) {
      const nextPct = clampPercent(nextPercent);
      const nextLbl = nextLabel.slice(0, 200);
      if (nextPct !== percent || nextLbl !== label) {
        lastRealChangeAt = Date.now();
      }
      percent = nextPct;
      label = nextLbl;
      await send();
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
): Promise<void> {
  const message = rawMessage.slice(0, 1000);
  await Promise.all([
    pool
      .query(
        `UPDATE projects
         SET status = 'failed',
             error_message = $1,
             progress_percent = NULL,
             progress_label = NULL,
             updated_at = NOW()
         WHERE id = $2`,
        [message, projectId],
      )
      .catch((err) => {
        console.error(
          `[worker:progress] Failed to mark project ${projectId} failed:`,
          err instanceof Error ? err.message : String(err),
        );
      }),
    publishProjectEvent({
      type: "project.status",
      projectId,
      status: "failed",
      errorMessage: message,
      timestamp: new Date().toISOString(),
    }).catch(() => {}),
  ]);
}

export async function markProjectReady(
  projectId: string,
  stageLabel = "All clips ready",
): Promise<void> {
  await Promise.all([
    pool.query(
      `UPDATE projects
       SET status = 'ready',
           error_message = NULL,
           progress_percent = 100,
           progress_label = $1,
           updated_at = NOW()
       WHERE id = $2`,
      [stageLabel, projectId],
    ),
    publishProjectEvent({
      type: "project.status",
      projectId,
      status: "ready",
      percent: 100,
      stageLabel,
      timestamp: new Date().toISOString(),
    }).catch(() => {}),
  ]);
}

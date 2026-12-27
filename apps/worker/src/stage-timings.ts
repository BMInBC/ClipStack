import type { PipelineTimingStage } from "@clipstack/shared";
import { pool } from "./db.js";

/**
 * Stamps when the active pipeline stage actually began running on a worker
 * (distinct from queue wait time and heartbeat `updated_at`).
 */
export async function recordStageStart(
  projectId: string,
  runId?: string,
): Promise<void> {
  try {
    await pool.query(
      `UPDATE projects
       SET stage_started_at = NOW()
       WHERE id = $1
         AND ($2::text IS NULL OR pipeline_run_id IS NULL OR pipeline_run_id = $2)`,
      [projectId, runId ?? null],
    );
  } catch (err) {
    console.warn(
      `[worker:timing] Failed to record stage start for ${projectId}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

export async function clearStageStart(
  projectId: string,
  runId?: string,
): Promise<void> {
  try {
    await pool.query(
      `UPDATE projects
       SET stage_started_at = NULL
       WHERE id = $1
         AND ($2::text IS NULL OR pipeline_run_id IS NULL OR pipeline_run_id = $2)`,
      [projectId, runId ?? null],
    );
  } catch {
    // non-fatal
  }
}

export async function recordStageTiming(params: {
  projectId: string;
  runId?: string;
  stage: PipelineTimingStage;
  videoDurationSec: number | null | undefined;
  queueWaitMs?: number;
  durationMs: number;
  outcome: "completed" | "failed";
}): Promise<void> {
  const safeDurationMs = Math.max(0, Math.round(params.durationMs));
  const safeQueueWaitMs = Math.max(0, Math.round(params.queueWaitMs ?? 0));
  const rawVideoSec = params.videoDurationSec;
  const videoDurationSec =
    typeof rawVideoSec === "number" &&
    Number.isFinite(rawVideoSec) &&
    rawVideoSec > 0
      ? Number(rawVideoSec.toFixed(2))
      : null;

  try {
    await pool.query(
      `INSERT INTO pipeline_stage_timings (
         project_id,
         pipeline_run_id,
         stage,
         video_duration_sec,
         queue_wait_ms,
         duration_ms,
         outcome
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        params.projectId,
        params.runId ?? null,
        params.stage,
        videoDurationSec,
        safeQueueWaitMs,
        safeDurationMs,
        params.outcome,
      ],
    );
  } catch (err) {
    console.warn(
      `[worker:timing] Failed to record ${params.stage} timing for ${params.projectId}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

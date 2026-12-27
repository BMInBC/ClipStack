import type { PipelineTimingStage } from "@clipstack/shared";
import { COLLECTIONS, newId, nowIso } from "@clipstack/shared/firestore";
import { db } from "./db.js";

/**
 * Stamps when the active pipeline stage actually began running on a worker.
 */
export async function recordStageStart(
  projectId: string,
  runId?: string,
): Promise<void> {
  try {
    const ref = db.collection(COLLECTIONS.projects).doc(projectId);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const current = snap.data()?.pipeline_run_id;
      if (runId && current !== null && current !== undefined && current !== runId) {
        return;
      }
      tx.update(ref, { stage_started_at: nowIso() });
    });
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
    const ref = db.collection(COLLECTIONS.projects).doc(projectId);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const current = snap.data()?.pipeline_run_id;
      if (runId && current !== null && current !== undefined && current !== runId) {
        return;
      }
      tx.update(ref, { stage_started_at: null });
    });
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
    const id = newId();
    await db.collection(COLLECTIONS.pipelineStageTimings).doc(id).set({
      id,
      project_id: params.projectId,
      pipeline_run_id: params.runId ?? null,
      stage: params.stage,
      video_duration_sec: videoDurationSec,
      queue_wait_ms: safeQueueWaitMs,
      duration_ms: safeDurationMs,
      outcome: params.outcome,
      created_at: nowIso(),
    });
  } catch (err) {
    console.warn(
      `[worker:timing] Failed to record ${params.stage} timing for ${params.projectId}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

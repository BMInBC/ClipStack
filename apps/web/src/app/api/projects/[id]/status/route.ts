import { NextResponse } from "next/server";
import {
  estimateProcessingTimeRange,
  getSimilarVideoDurationBounds,
  type PipelineTimingStage,
  type ProcessingTimeEstimate,
  type StageTimingSample,
} from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import { getProjectPipelineQueueState } from "@/lib/redis";

export const dynamic = "force-dynamic";

const TIMING_CACHE_TTL_MS = 60_000;
const timingCache = new Map<
  string,
  { fetchedAtMs: number; samples: StageTimingSample[] }
>();

async function loadCachedSimilarSamples(
  durationSec: number,
): Promise<StageTimingSample[]> {
  const bounds = getSimilarVideoDurationBounds(durationSec);
  const key = `${Math.floor(bounds.minSec)}:${Math.ceil(bounds.maxSec)}`;
  const cached = timingCache.get(key);
  if (cached && Date.now() - cached.fetchedAtMs < TIMING_CACHE_TTL_MS) {
    return cached.samples;
  }

  const timingRes = await pool.query<{
    stage: PipelineTimingStage;
    video_duration_sec: string;
    queue_wait_ms: number;
    duration_ms: number;
  }>(
    `SELECT stage, video_duration_sec, queue_wait_ms, duration_ms
     FROM pipeline_stage_timings
     WHERE outcome = 'completed'
       AND video_duration_sec IS NOT NULL
       AND video_duration_sec >= $1
       AND video_duration_sec <= $2
     ORDER BY created_at DESC
     LIMIT 600`,
    [bounds.minSec, bounds.maxSec],
  );
  const samples: StageTimingSample[] = timingRes.rows.map((r) => ({
    stage: r.stage,
    videoDurationSec: Number(r.video_duration_sec),
    queueWaitMs: Number(r.queue_wait_ms) || 0,
    durationMs: Number(r.duration_ms) || 0,
  }));
  timingCache.set(key, { fetchedAtMs: Date.now(), samples });
  return samples;
}

/**
 * Ultra-lightweight status poll endpoint.
 * Strictly selects ONLY status and progress columns from `projects` — never
 * transcripts, words, full_text, edit_timeline, face_track, or clips.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const { id } = await context.params;
    const res = await pool.query<{
      id: string;
      status: string;
      progress_percent: number | null;
      progress_label: string | null;
      error_message: string | null;
      pipeline_run_id: string | null;
      duration_sec: string | null;
      stage_started_at: string | null;
      updated_at: string | null;
    }>(
      `SELECT p.id,
              p.status,
              p.progress_percent,
              p.progress_label,
              p.error_message,
              p.pipeline_run_id,
              p.duration_sec,
              p.stage_started_at,
              p.updated_at
       FROM projects p
       LEFT JOIN team_members tm ON tm.team_id = p.team_id AND tm.user_id = $2
       WHERE p.id = $1
         AND (p.user_id = $2 OR tm.user_id IS NOT NULL)
       LIMIT 1`,
      [id, auth.user.id],
    );

    const row = res.rows[0];
    if (!row) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    const isProcessing =
      row.status === "ingesting" ||
      row.status === "transcribing" ||
      row.status === "analyzing";
    const queueInfo = isProcessing
      ? await getProjectPipelineQueueState(id).catch(() => ({
          state: "none" as const,
          jobsAhead: 0,
          activeCount: 0,
        }))
      : { state: "none" as const, jobsAhead: 0, activeCount: 0 };

    const numericDurationSec =
      row.duration_sec !== null ? Number(row.duration_sec) : null;
    let eta: ProcessingTimeEstimate | null = null;
    if (
      isProcessing &&
      numericDurationSec !== null &&
      Number.isFinite(numericDurationSec) &&
      numericDurationSec > 0
    ) {
      try {
        const samples = await loadCachedSimilarSamples(numericDurationSec);
        const stageStartedMs = row.stage_started_at
          ? Date.parse(row.stage_started_at)
          : NaN;
        const elapsedInCurrentStageMs = Number.isFinite(stageStartedMs)
          ? Math.max(0, Date.now() - stageStartedMs)
          : 0;
        const concurrency =
          Number.parseInt(process.env.MEDIA_FAST_CONCURRENCY || "2", 10) || 2;
        eta = estimateProcessingTimeRange({
          currentStage: row.status as PipelineTimingStage,
          videoDurationSec: numericDurationSec,
          samples,
          queueState: queueInfo.state,
          jobsAhead: queueInfo.jobsAhead ?? 0,
          concurrency,
          elapsedInCurrentStageMs,
        });
      } catch (etaErr) {
        console.warn(
          "[GET /api/projects/[id]/status] Failed to compute ETA:",
          etaErr instanceof Error ? etaErr.message : etaErr,
        );
      }
    }

    return NextResponse.json({
      id: row.id,
      status: row.status,
      progress_percent:
        typeof row.progress_percent === "number" ? row.progress_percent : null,
      progress_label: row.progress_label ?? null,
      error_message: row.error_message ?? null,
      pipeline_run_id: row.pipeline_run_id ?? null,
      duration_sec: numericDurationSec,
      queue_state: queueInfo.state,
      eta,
      stage_started_at: row.stage_started_at ?? null,
      updated_at: row.updated_at ?? null,
    });
  } catch (err) {
    console.error("[GET /api/projects/[id]/status]", err);
    return NextResponse.json(
      { error: "Failed to load project status" },
      { status: 500 },
    );
  }
}

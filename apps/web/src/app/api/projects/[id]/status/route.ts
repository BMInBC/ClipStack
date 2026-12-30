import { NextResponse } from "next/server";
import {
  estimateProcessingTimeRange,
  getSimilarVideoDurationBounds,
  type PipelineTimingStage,
  type ProcessingTimeEstimate,
  type StageTimingSample,
} from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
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

  const snap = await db
    .collection(COLLECTIONS.pipelineStageTimings)
    .where("outcome", "==", "completed")
    .orderBy("created_at", "desc")
    .limit(600)
    .get();

  const samples: StageTimingSample[] = [];
  for (const doc of snap.docs) {
    const r = doc.data() as Record<string, unknown>;
    const vSec =
      r.video_duration_sec !== null && r.video_duration_sec !== undefined
        ? Number(r.video_duration_sec)
        : NaN;
    if (!Number.isFinite(vSec) || vSec < bounds.minSec || vSec > bounds.maxSec) {
      continue;
    }
    samples.push({
      stage: r.stage as PipelineTimingStage,
      videoDurationSec: vSec,
      queueWaitMs: Number(r.queue_wait_ms) || 0,
      durationMs: Number(r.duration_ms) || 0,
    });
  }
  timingCache.set(key, { fetchedAtMs: Date.now(), samples });
  return samples;
}

/**
 * Lightweight status poll endpoint — reads ONLY the small `projects/{id}` metadata
 * document, never R2 transcript/face_track/edit_timeline blobs or clip lists.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const { id } = await context.params;
    const snap = await db.collection(COLLECTIONS.projects).doc(id).get();
    if (!snap.exists) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const row = snap.data() as Record<string, unknown>;
    const ownerId = String(row.user_id ?? "");
    const teamId = typeof row.team_id === "string" && row.team_id ? row.team_id : null;

    if (teamId) {
      // Team projects require active team membership even if the caller originally uploaded the project.
      const memberSnap = await db
        .collection(COLLECTIONS.teamMembers)
        .where("team_id", "==", teamId)
        .where("user_id", "==", auth.user.id)
        .limit(1)
        .get();
      if (memberSnap.empty) {
        return NextResponse.json({ error: "Project not found" }, { status: 404 });
      }
    } else if (ownerId !== auth.user.id) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    const status = String(row.status ?? "uploading");
    const isProcessing =
      status === "ingesting" ||
      status === "transcribing" ||
      status === "analyzing";
    const queueInfo = isProcessing
      ? await getProjectPipelineQueueState(id).catch(() => ({
          state: "none" as const,
          jobsAhead: 0,
          activeCount: 0,
        }))
      : { state: "none" as const, jobsAhead: 0, activeCount: 0 };

    const numericDurationSec =
      row.duration_sec !== null && row.duration_sec !== undefined
        ? Number(row.duration_sec)
        : null;
    let eta: ProcessingTimeEstimate | null = null;
    if (
      isProcessing &&
      numericDurationSec !== null &&
      Number.isFinite(numericDurationSec) &&
      numericDurationSec > 0
    ) {
      try {
        const samples = await loadCachedSimilarSamples(numericDurationSec);
        const stageStartedMs =
          typeof row.stage_started_at === "string"
            ? Date.parse(row.stage_started_at)
            : NaN;
        const elapsedInCurrentStageMs = Number.isFinite(stageStartedMs)
          ? Math.max(0, Date.now() - stageStartedMs)
          : 0;
        const concurrency =
          Number.parseInt(process.env.MEDIA_FAST_CONCURRENCY || "2", 10) || 2;
        eta = estimateProcessingTimeRange({
          currentStage: status as PipelineTimingStage,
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

    const includeClips =
      new URL(request.url).searchParams.get("include_clips") === "1" ||
      status === "ready";
    let clipStatuses:
      | Array<{
          id: string;
          status: string;
          error_message: string | null;
          has_output: boolean;
        }>
      | undefined;
    if (includeClips) {
      const clipsSnap = await db
        .collection(COLLECTIONS.clips)
        .where("project_id", "==", id)
        .select("status", "error_message", "output_r2_key", "exported_r2_key")
        .get();
      clipStatuses = clipsSnap.docs.map((doc) => {
        const d = doc.data() as Record<string, unknown>;
        return {
          id: doc.id,
          status: String(d.status ?? "draft"),
          error_message:
            typeof d.error_message === "string" ? d.error_message : null,
          has_output: Boolean(d.output_r2_key || d.exported_r2_key),
        };
      });
    }

    return NextResponse.json({
      id: snap.id,
      status,
      progress_percent:
        typeof row.progress_percent === "number" ? row.progress_percent : null,
      progress_label:
        typeof row.progress_label === "string" ? row.progress_label : null,
      error_message:
        typeof row.error_message === "string" ? row.error_message : null,
      pipeline_run_id:
        typeof row.pipeline_run_id === "string" ? row.pipeline_run_id : null,
      duration_sec: numericDurationSec,
      queue_state: queueInfo.state,
      eta,
      stage_started_at:
        typeof row.stage_started_at === "string" ? row.stage_started_at : null,
      updated_at: typeof row.updated_at === "string" ? row.updated_at : null,
      ...(clipStatuses ? { clips: clipStatuses } : {}),
    });
  } catch (err) {
    console.error("[GET /api/projects/[id]/status]", err);
    return NextResponse.json(
      { error: "Failed to load project status" },
      { status: 500 },
    );
  }
}

import { NextResponse } from "next/server";
import {
  computePlatformFit,
  DEFAULT_BRAND_KIT,
  estimateProcessingTimeRange,
  getPlanConfig,
  getSegmentsTotalDuration,
  getSimilarVideoDurationBounds,
  hasPlanFeature,
  normalizeClipEditData,
  normalizeClipSegments,
  type PipelineTimingStage,
  type ProcessingTimeEstimate,
  type StageTimingSample,
} from "@clipstack/shared";
import {
  deleteObjectsFromS3,
  getPresignedGetUrl,
} from "@clipstack/shared/storage";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import { getProjectPipelineQueueState } from "@/lib/redis";
import {
  requireProjectRole,
  resolveProjectAccess,
} from "@/lib/workspace";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const { id } = await context.params;

    const access = await resolveProjectAccess(auth.user.id, id);
    if (!access) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const projectRow = access.project;

    const [transcriptRes, clipsRes, kitRes] = await Promise.all([
      pool.query(
        "SELECT id, language, full_text, words, timing_granularity FROM transcripts WHERE project_id = $1",
        [id],
      ),
      pool.query(
        `SELECT id, project_id, title, hook_reason, start_sec, end_sec,
                segments, layout_mode, crop_config, caption_preset, category, edit_data,
                status, output_r2_key, srt_r2_key, created_at
         FROM clips
         WHERE project_id = $1
         ORDER BY start_sec ASC`,
        [id],
      ),
      projectRow.team_id
        ? pool.query<{ brand_kit: Record<string, unknown> | null }>(
            "SELECT brand_kit FROM teams WHERE id = $1",
            [projectRow.team_id],
          )
        : pool.query<{ brand_kit: Record<string, unknown> | null }>(
            "SELECT brand_kit FROM users WHERE id = $1",
            [projectRow.user_id],
          ),
    ]);

    const proxyUrl = projectRow.proxy_r2_key
      ? await getPresignedGetUrl(projectRow.proxy_r2_key, 14400)
      : null;

    const viralityAllowed = hasPlanFeature(
      access.effectivePlanTier,
      "virality_score",
    );
    const packagingAllowed = hasPlanFeature(
      access.effectivePlanTier,
      "packaging_tool",
    );

    const clips = await Promise.all(
      clipsRes.rows.map(async (clip) => {
        const safeSlug = String(clip.title || "clip")
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .slice(0, 48);

        const [outputUrl, previewUrl, srtUrl] = await Promise.all([
          clip.status === "completed" && clip.output_r2_key
            ? getPresignedGetUrl(clip.output_r2_key, 14400, `${safeSlug}.mp4`)
            : Promise.resolve(null),
          clip.status === "completed" && clip.output_r2_key
            ? getPresignedGetUrl(clip.output_r2_key, 14400)
            : Promise.resolve(null),
          clip.status === "completed" && clip.srt_r2_key
            ? getPresignedGetUrl(clip.srt_r2_key, 14400, `${safeSlug}.srt`)
            : Promise.resolve(null),
        ]);

        const startSec = Number(clip.start_sec);
        const endSec = Number(clip.end_sec);
        const segs = normalizeClipSegments(startSec, endSec, clip.segments);
        const editData = normalizeClipEditData({
          raw: clip.edit_data,
          startSec,
          endSec,
          segments: segs,
          layoutMode: clip.layout_mode,
          xOffsetRatio: clip.crop_config?.xOffsetRatio,
          autoTrack: clip.crop_config?.autoTrack,
          captionPreset: clip.caption_preset,
        });

        const platformFit =
          editData.platform_fit ??
          computePlatformFit({
            durationSec: getSegmentsTotalDuration(segs),
            segmentCount: segs.length,
            title: String(clip.title ?? ""),
            hookReason: String(clip.hook_reason ?? ""),
            score: editData.score,
          });

        const gatedEditData = {
          ...editData,
          platform_fit: platformFit,
          score: viralityAllowed ? editData.score : null,
          packaging: packagingAllowed ? editData.packaging : null,
        };

        return {
          ...clip,
          start_sec: startSec,
          end_sec: endSec,
          segments: segs,
          edit_data: gatedEditData,
          score_locked: !viralityAllowed,
          packaging_locked: !packagingAllowed,
          output_url: outputUrl,
          preview_url: previewUrl,
          srt_url: srtUrl,
        };
      }),
    );

    const transcriptRow = transcriptRes.rows[0] ?? null;
    const rawBrandKit = kitRes.rows[0]?.brand_kit ?? null;
    const brandKit = hasPlanFeature(access.effectivePlanTier, "brand_kits")
      ? { ...DEFAULT_BRAND_KIT, ...(rawBrandKit ?? {}) }
      : { ...DEFAULT_BRAND_KIT };

    const isProcessing =
      projectRow.status === "ingesting" ||
      projectRow.status === "transcribing" ||
      projectRow.status === "analyzing";
    const queueInfo = isProcessing
      ? await getProjectPipelineQueueState(id).catch(() => ({
          state: "none" as const,
          jobsAhead: 0,
          activeCount: 0,
        }))
      : { state: "none" as const, jobsAhead: 0, activeCount: 0 };
    const queueState = queueInfo.state;

    const numericDurationSec =
      projectRow.duration_sec !== null ? Number(projectRow.duration_sec) : null;
    let processingEta: ProcessingTimeEstimate | null = null;
    if (
      isProcessing &&
      numericDurationSec !== null &&
      Number.isFinite(numericDurationSec) &&
      numericDurationSec > 0
    ) {
      try {
        const bounds = getSimilarVideoDurationBounds(numericDurationSec);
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
        const stageStartedMs = projectRow.stage_started_at
          ? Date.parse(projectRow.stage_started_at)
          : NaN;
        const elapsedInCurrentStageMs = Number.isFinite(stageStartedMs)
          ? Math.max(0, Date.now() - stageStartedMs)
          : 0;
        const concurrency =
          Number.parseInt(process.env.MEDIA_FAST_CONCURRENCY || "2", 10) || 2;
        processingEta = estimateProcessingTimeRange({
          currentStage: projectRow.status as PipelineTimingStage,
          videoDurationSec: numericDurationSec,
          samples,
          queueState,
          jobsAhead: queueInfo.jobsAhead ?? 0,
          concurrency,
          elapsedInCurrentStageMs,
        });
      } catch (etaErr) {
        console.warn(
          "[GET /api/projects/[id]] Failed to compute processing ETA:",
          etaErr instanceof Error ? etaErr.message : etaErr,
        );
      }
    }

    return NextResponse.json({
      project: {
        ...projectRow,
        queue_state: queueState,
        eta: processingEta,
        duration_sec: numericDurationSec,
        fps: projectRow.fps !== null ? Number(projectRow.fps) : 30,
        face_track: Array.isArray(projectRow.face_track)
          ? projectRow.face_track
          : [],
        proxy_url: proxyUrl,
      },
      transcript: transcriptRow
        ? {
            id: transcriptRow.id,
            language: transcriptRow.language,
            full_text: transcriptRow.full_text,
            words: Array.isArray(transcriptRow.words) ? transcriptRow.words : [],
            timing_granularity:
              transcriptRow.timing_granularity === "segment" ||
              transcriptRow.timing_granularity === "none"
                ? transcriptRow.timing_granularity
                : "word",
          }
        : null,
      clips,
      brandKit,
      access: {
        role: access.role,
        effectivePlanTier: access.effectivePlanTier,
        planConfig: getPlanConfig(access.effectivePlanTier),
      },
    });
  } catch (err) {
    console.error("[GET /api/projects/[id]]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load project" },
      { status: 500 },
    );
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const { id } = await context.params;

    const access = await resolveProjectAccess(auth.user.id, id);
    if (!access) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const roleErr = requireProjectRole(access.role, ["owner"]);
    if (roleErr) return roleErr;
    const project = access.project;

    const clipsRes = await pool.query<{
      output_r2_key: string | null;
      srt_r2_key: string | null;
    }>(
      `SELECT output_r2_key, srt_r2_key
       FROM clips
       WHERE project_id = $1`,
      [id],
    );

    const keysToDelete: Array<string | null> = [
      project.source_r2_key,
      project.proxy_r2_key,
      project.audio_r2_key,
      ...clipsRes.rows.flatMap((c) => [c.output_r2_key, c.srt_r2_key]),
    ];

    await pool.query("DELETE FROM projects WHERE id = $1", [id]);

    try {
      await deleteObjectsFromS3(keysToDelete);
    } catch (storageErr) {
      console.warn(
        `[DELETE /api/projects/${id}] Project deleted from DB, but failed to remove some S3 objects:`,
        storageErr instanceof Error ? storageErr.message : storageErr,
      );
    }

    return NextResponse.json({ deletedId: id });
  } catch (err) {
    console.error("[DELETE /api/projects/[id]]", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : "Failed to delete project",
      },
      { status: 500 },
    );
  }
}

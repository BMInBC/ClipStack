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
  resolveWordTimestampOverlaps,
  type PipelineTimingStage,
  type ProcessingTimeEstimate,
  type StageTimingSample,
  type WordToken,
} from "@clipstack/shared";
import {
  batchDeleteRefs,
} from "@clipstack/shared/firestore";
import {
  deleteObjectsFromS3,
  getJsonFromS3,
  getPresignedGetUrl,
} from "@clipstack/shared/storage";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import { getProjectPipelineQueueState } from "@/lib/redis";
import { resolveR2MultipartUploadState } from "@/lib/upload-server";
import {
  getRemovedTeamNoticeForProject,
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

    const access = await resolveProjectAccess(auth.user.id, id, {
      includeFaceTrack: true,
    });
    if (!access) {
      const removed = await getRemovedTeamNoticeForProject(auth.user.id, id);
      if (removed) {
        return NextResponse.json(
          {
            error: `You no longer have access to ${removed.teamName}. Your personal workspace and projects are unaffected.`,
            code: "TEAM_ACCESS_REMOVED",
            teamId: removed.teamId,
            teamName: removed.teamName,
          },
          { status: 403 },
        );
      }
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const projectRow = access.project;

    const [transcriptSnap, clipsSnap, kitSnap] = await Promise.all([
      db.collection(COLLECTIONS.transcripts).doc(id).get(),
      db.collection(COLLECTIONS.clips).where("project_id", "==", id).get(),
      projectRow.team_id
        ? db.collection(COLLECTIONS.teams).doc(projectRow.team_id).get()
        : db.collection(COLLECTIONS.users).doc(projectRow.user_id).get(),
    ]);

    const sortedClipDocs = clipsSnap.docs
      .map((d): Record<string, unknown> => ({ id: d.id, ...(d.data() as Record<string, unknown>) }))
      .sort((a, b) => Number(a.start_sec ?? 0) - Number(b.start_sec ?? 0));

    const wordsKey = transcriptSnap.exists
      ? (transcriptSnap.data()?.words_r2_key as string | undefined)
      : undefined;
    const transcriptBlob = wordsKey
      ? await getJsonFromS3<{ words?: unknown[] }>(wordsKey)
      : null;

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
      sortedClipDocs.map(async (clip) => {
        const safeSlug = String(clip.title || "clip")
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .slice(0, 48);

        const outputKey =
          typeof clip.output_r2_key === "string" ? clip.output_r2_key : null;
        const srtKey =
          typeof clip.srt_r2_key === "string" ? clip.srt_r2_key : null;

        const [outputUrl, previewUrl, srtUrl] = await Promise.all([
          clip.status === "completed" && outputKey
            ? getPresignedGetUrl(outputKey, 14400, `${safeSlug}.mp4`)
            : Promise.resolve(null),
          clip.status === "completed" && outputKey
            ? getPresignedGetUrl(outputKey, 14400)
            : Promise.resolve(null),
          clip.status === "completed" && srtKey
            ? getPresignedGetUrl(srtKey, 14400, `${safeSlug}.srt`)
            : Promise.resolve(null),
        ]);

        const startSec = Number(clip.start_sec ?? 0);
        const endSec = Number(clip.end_sec ?? 0);
        const segs = normalizeClipSegments(
          startSec,
          endSec,
          clip.segments as Parameters<typeof normalizeClipSegments>[2],
        );
        const cropCfg = (clip.crop_config ?? {}) as {
          xOffsetRatio?: number;
          autoTrack?: boolean;
        };
        const editData = normalizeClipEditData({
          raw: clip.edit_data as Parameters<typeof normalizeClipEditData>[0]["raw"],
          startSec,
          endSec,
          segments: segs,
          layoutMode: (clip.layout_mode as "crop_9_16" | "fit_blur" | "split_screen") || "crop_9_16",
          xOffsetRatio: cropCfg.xOffsetRatio,
          autoTrack: cropCfg.autoTrack,
          captionPreset: String(clip.caption_preset ?? "karaoke_lime"),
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

    const transcriptRow = transcriptSnap.exists
      ? {
          id: transcriptSnap.id,
          language: String(transcriptSnap.data()?.language ?? "en"),
          words: Array.isArray(transcriptBlob?.words)
            ? resolveWordTimestampOverlaps(transcriptBlob.words as WordToken[]).words
            : [],
          timing_granularity: String(
            transcriptSnap.data()?.timing_granularity ?? "word",
          ),
          updated_at:
            typeof transcriptSnap.data()?.updated_at === "string"
              ? (transcriptSnap.data()?.updated_at as string)
              : null,
        }
      : null;
    const rawBrandKit = (kitSnap.data()?.brand_kit ?? null) as Record<
      string,
      unknown
    > | null;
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
        const timingSnap = await db
          .collection(COLLECTIONS.pipelineStageTimings)
          .where("outcome", "==", "completed")
          .orderBy("created_at", "desc")
          .limit(600)
          .get();
        const samples: StageTimingSample[] = [];
        for (const doc of timingSnap.docs) {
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

    let uploadMeta: {
      upload_file_name: string | null;
      upload_file_size: number | null;
      upload_file_last_modified: number | null;
      upload_part_size: number | null;
      upload_uploaded_parts: number;
      upload_total_parts: number | null;
      upload_uploaded_bytes: number;
      upload_session_expired: boolean;
      has_rights_confirmation: boolean;
      resolved_percent: number | null;
    } | null = null;

    if (projectRow.status === "uploading") {
      try {
        const [rawProjSnap, rcSnap] = await Promise.all([
          db.collection(COLLECTIONS.projects).doc(id).get(),
          db
            .collection(COLLECTIONS.rightsConfirmations)
            .where("project_id", "==", id)
            .limit(1)
            .get()
            .catch(() => null),
        ]);
        const hasRightsConfirmation = rcSnap ? !rcSnap.empty : false;
        const rawProj = (rawProjSnap.data() ?? {}) as Record<string, unknown>;
        const fileName =
          typeof rawProj.upload_file_name === "string" && rawProj.upload_file_name.trim()
            ? rawProj.upload_file_name
            : null;
        const fileSize =
          typeof rawProj.upload_file_size === "number" &&
          Number.isFinite(rawProj.upload_file_size)
            ? rawProj.upload_file_size
            : null;
        const fileLastModified =
          typeof rawProj.upload_file_last_modified === "number" &&
          Number.isFinite(rawProj.upload_file_last_modified)
            ? rawProj.upload_file_last_modified
            : null;
        const storedUploadId =
          typeof rawProj.upload_id === "string" && rawProj.upload_id.trim()
            ? rawProj.upload_id
            : null;
        const storedPartSize =
          typeof rawProj.upload_part_size === "number" &&
          Number.isFinite(rawProj.upload_part_size)
            ? rawProj.upload_part_size
            : null;

        if (projectRow.source_r2_key) {
          const r2State = await resolveR2MultipartUploadState({
            sourceKey: projectRow.source_r2_key,
            storedUploadId,
            fileSizeBytes: fileSize,
            storedPartSize,
          });
          uploadMeta = {
            upload_file_name: fileName,
            upload_file_size: fileSize,
            upload_file_last_modified: fileLastModified,
            upload_part_size: r2State.partSize ?? storedPartSize,
            upload_uploaded_parts: r2State.uploadedPartsCount,
            upload_total_parts: r2State.totalParts,
            upload_uploaded_bytes: r2State.uploadedBytes,
            upload_session_expired: r2State.expired,
            has_rights_confirmation: hasRightsConfirmation,
            resolved_percent: r2State.percent,
          };
        } else {
          uploadMeta = {
            upload_file_name: fileName,
            upload_file_size: fileSize,
            upload_file_last_modified: fileLastModified,
            upload_part_size: storedPartSize,
            upload_uploaded_parts: 0,
            upload_total_parts: null,
            upload_uploaded_bytes: 0,
            upload_session_expired: true,
            has_rights_confirmation: hasRightsConfirmation,
            resolved_percent: projectRow.progress_percent,
          };
        }
      } catch (uploadErr) {
        console.warn(
          "[GET /api/projects/[id]] Failed to inspect R2 multipart upload state:",
          uploadErr instanceof Error ? uploadErr.message : uploadErr,
        );
      }
    }

    return NextResponse.json({
      project: {
        ...projectRow,
        progress_percent:
          projectRow.status === "uploading" && uploadMeta?.resolved_percent !== null && uploadMeta?.resolved_percent !== undefined
            ? uploadMeta.resolved_percent
            : projectRow.progress_percent,
        upload_file_name: uploadMeta?.upload_file_name ?? null,
        upload_file_size: uploadMeta?.upload_file_size ?? null,
        upload_file_last_modified: uploadMeta?.upload_file_last_modified ?? null,
        upload_part_size: uploadMeta?.upload_part_size ?? null,
        upload_uploaded_parts: uploadMeta?.upload_uploaded_parts ?? null,
        upload_total_parts: uploadMeta?.upload_total_parts ?? null,
        upload_uploaded_bytes: uploadMeta?.upload_uploaded_bytes ?? null,
        upload_session_expired: uploadMeta?.upload_session_expired ?? false,
        has_rights_confirmation: uploadMeta?.has_rights_confirmation ?? true,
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
            words: Array.isArray(transcriptRow.words) ? transcriptRow.words : [],
            timing_granularity:
              transcriptRow.timing_granularity === "segment" ||
              transcriptRow.timing_granularity === "none"
                ? transcriptRow.timing_granularity
                : "word",
            updated_at: transcriptRow.updated_at,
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
      const removed = await getRemovedTeamNoticeForProject(auth.user.id, id);
      if (removed) {
        return NextResponse.json(
          {
            error: `You no longer have access to ${removed.teamName}. Your personal workspace and projects are unaffected.`,
            code: "TEAM_ACCESS_REMOVED",
            teamId: removed.teamId,
            teamName: removed.teamName,
          },
          { status: 403 },
        );
      }
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const roleErr = requireProjectRole(access.role, ["owner"]);
    if (roleErr) return roleErr;
    const project = access.project;

    const [clipsSnap, assetsSnap, transcriptSnap] = await Promise.all([
      db.collection(COLLECTIONS.clips).where("project_id", "==", id).get(),
      db.collection(COLLECTIONS.writtenAssets).where("project_id", "==", id).get(),
      db.collection(COLLECTIONS.transcripts).doc(id).get(),
    ]);

    const keysToDelete: Array<string | null | undefined> = [
      project.source_r2_key,
      project.proxy_r2_key,
      project.audio_r2_key,
      project.face_track_r2_key,
      project.edit_timeline_r2_key,
      transcriptSnap.exists
        ? (transcriptSnap.data()?.words_r2_key as string | null | undefined)
        : null,
      ...clipsSnap.docs.flatMap((c) => [
        c.data().output_r2_key as string | null | undefined,
        c.data().srt_r2_key as string | null | undefined,
      ]),
    ];

    await batchDeleteRefs(db, [
      ...clipsSnap.docs.map((d) => d.ref),
      ...assetsSnap.docs.map((d) => d.ref),
      ...(transcriptSnap.exists ? [transcriptSnap.ref] : []),
      db.collection(COLLECTIONS.projects).doc(id),
    ]);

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

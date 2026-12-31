import { NextResponse } from "next/server";
import {
  type BrandKit,
  buildProjectEditTimeline,
  canUseAspectRatio,
  canUseExportResolution,
  type ClipEditData,
  type ClipSegment,
  DEFAULT_BRAND_KIT,
  evaluateDailyExportCap,
  formatUserFriendlyError,
  getPlanConfig,
  hasPlanFeature,
  type LayoutMode,
  normalizeClipEditData,
  normalizeClipSegments,
  renderRequestSchema,
  type WordToken,
} from "@clipstack/shared";
import { newId, nowIso } from "@clipstack/shared/firestore";
import { getJsonFromS3 } from "@clipstack/shared/storage";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import {
  addMediaRenderJob,
  clearClipRenderCancellation,
  getClipRenderQueueState,
} from "@/lib/redis";
import {
  buildRemovedTeamResponseIfNeeded,
  getUserDailyExportCounts,
  requireProjectRole,
  resolveProjectAccess,
} from "@/lib/workspace";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const { id } = await context.params;
    const rawBody = await request.json().catch(() => ({}));
    const parsedBody = renderRequestSchema.safeParse(rawBody);
    if (!parsedBody.success) {
      return NextResponse.json(
        { error: "Invalid render parameters", details: parsedBody.error.flatten() },
        { status: 400 },
      );
    }

    const clipSnap = await db.collection(COLLECTIONS.clips).doc(id).get();
    if (!clipSnap.exists) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const cData = clipSnap.data() as Record<string, unknown>;
    const projectId = String(cData.project_id ?? "");

    const access = await resolveProjectAccess(auth.user.id, projectId);
    if (!access) {
      const removedRes = await buildRemovedTeamResponseIfNeeded(
        auth.user.id,
        projectId,
      );
      if (removedRes) return removedRes;
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const roleErr = requireProjectRole(access.role, ["owner", "editor"]);
    if (roleErr) return roleErr;

    const [ownerSnap, teamSnap, transcriptSnap] = await Promise.all([
      db.collection(COLLECTIONS.users).doc(access.project.user_id).get(),
      access.project.team_id
        ? db.collection(COLLECTIONS.teams).doc(access.project.team_id).get()
        : Promise.resolve(null),
      db.collection(COLLECTIONS.transcripts).doc(projectId).get(),
    ]);
    const wordsKey = transcriptSnap.exists
      ? (transcriptSnap.data()?.words_r2_key as string | undefined)
      : undefined;
    const transcriptBlob = await getJsonFromS3<{ words?: WordToken[] }>(wordsKey);

    const row = {
      clip_id: clipSnap.id,
      project_id: projectId,
      title: String(cData.title ?? ""),
      start_sec: String(cData.start_sec ?? "0"),
      end_sec: String(cData.end_sec ?? "0"),
      segments: (Array.isArray(cData.segments) ? cData.segments : null) as ClipSegment[] | null,
      layout_mode: (cData.layout_mode as LayoutMode) || "crop_9_16",
      crop_config: (cData.crop_config as { xOffsetRatio?: number; autoTrack?: boolean } | null) ?? null,
      caption_preset: String(cData.caption_preset ?? "karaoke_lime"),
      edit_data: (cData.edit_data as Partial<ClipEditData> | null) ?? null,
      source_r2_key: access.project.source_r2_key,
      proxy_r2_key: access.project.proxy_r2_key,
      fps: access.project.fps,
      duration_sec: access.project.duration_sec,
      width: access.project.width,
      height: access.project.height,
      team_id: access.project.team_id,
      user_brand_kit: (ownerSnap.data()?.brand_kit as Partial<BrandKit> | null) ?? null,
      team_brand_kit: (teamSnap?.data()?.brand_kit as Partial<BrandKit> | null) ?? null,
      words: Array.isArray(transcriptBlob?.words) ? transcriptBlob.words : null,
    };

    if (!row.source_r2_key) {
      const freeRetentionDays = getPlanConfig("free").mediaRetentionDays ?? 30;
      return NextResponse.json(
        {
          error: `Original video was automatically deleted after ${freeRetentionDays} days on the Free plan. Re-upload the video or upgrade to Starter/Pro.`,
        },
        { status: 410 },
      );
    }

    const startSec = Number.parseFloat(row.start_sec);
    const endSec = Number.parseFloat(row.end_sec);
    const segments = normalizeClipSegments(startSec, endSec, row.segments);
    const editData = normalizeClipEditData({
      raw: row.edit_data,
      startSec,
      endSec,
      segments,
      layoutMode: row.layout_mode,
      xOffsetRatio: row.crop_config?.xOffsetRatio,
      autoTrack: row.crop_config?.autoTrack,
      captionPreset: row.caption_preset,
    });

    const plan = access.effectivePlanTier;
    const planConfig = getPlanConfig(plan);
    const requestedResolution =
      parsedBody.data?.resolution ??
      editData.output.resolution ??
      planConfig.maxExportResolution;
    const requestedAspect =
      parsedBody.data?.aspect_ratio ?? editData.output.aspect ?? "9:16";

    if (!canUseAspectRatio(plan, requestedAspect)) {
      return NextResponse.json(
        {
          error: `Aspect ratio ${requestedAspect} requires Starter or Pro plan.`,
        },
        { status: 403 },
      );
    }

    if (!canUseExportResolution(plan, requestedResolution)) {
      return NextResponse.json(
        {
          error: `${requestedResolution.toUpperCase()} export is not available on the ${planConfig.label} plan (max ${planConfig.maxExportResolution.toUpperCase()}).`,
        },
        { status: 403 },
      );
    }

    if (
      editData.reframe.moving_subject_track &&
      !hasPlanFeature(plan, "moving_subject_tracking")
    ) {
      return NextResponse.json(
        {
          error: "Moving-subject tracking requires the Pro plan.",
        },
        { status: 403 },
      );
    }

    const counts = await getUserDailyExportCounts(auth.user.id);
    const dailyCap = evaluateDailyExportCap({
      planTier: plan,
      resolution: requestedResolution,
      exportsTodayTotal: counts.totalToday,
      exportsToday4k: counts.count4kToday,
    });

    if (!dailyCap.allowed) {
      return NextResponse.json(
        { error: dailyCap.reason || "Daily export fair-use cap reached." },
        { status: 429 },
      );
    }

    const brandKitsAllowed = hasPlanFeature(plan, "brand_kits");
    const rawKit = row.team_id ? row.team_brand_kit : row.user_brand_kit;
    const brandKit: BrandKit = brandKitsAllowed
      ? { ...DEFAULT_BRAND_KIT, ...(rawKit ?? {}) }
      : { ...DEFAULT_BRAND_KIT };
    const words = Array.isArray(row.words) ? row.words : [];

    const updatedEditData: ClipEditData = {
      ...editData,
      output: {
        ...editData.output,
        aspect: requestedAspect,
        resolution: requestedResolution,
      },
      overlays:
        brandKitsAllowed && brandKit.logoR2Key
          ? [
              {
                type: "logo",
                r2_key: brandKit.logoR2Key,
                position: brandKit.logoPosition ?? "top_right",
                scale: brandKit.logoScale ?? 0.14,
                opacity: brandKit.logoOpacity ?? 0.9,
              },
            ]
          : editData.overlays,
    };

    const timeline = buildProjectEditTimeline({
      source: {
        original: row.source_r2_key,
        proxy: row.proxy_r2_key,
        fps: Number.parseFloat(row.fps ?? "30") || 30,
        durationSec: Number.parseFloat(row.duration_sec ?? "0") || 0,
        width: row.width ?? 1920,
        height: row.height ?? 1080,
      },
      words,
      clips: [
        {
          id: row.clip_id,
          title: row.title,
          start_sec: startSec,
          end_sec: endSec,
          segments,
          layout_mode: row.layout_mode,
          crop_config: row.crop_config,
          caption_preset: editData.captions.style_id || row.caption_preset,
          edit_data: updatedEditData,
        },
      ],
    });

    // Prevent duplicate render jobs while this clip is already queued or rendering.
    // Completed and failed jobs are ignored so retrying a failed export works cleanly.
    const existingRender = await getClipRenderQueueState(id);
    if (existingRender.state !== "none") {
      return NextResponse.json(
        {
          error:
            existingRender.state === "active"
              ? "This clip is already rendering. Please wait for the current export to finish."
              : "This clip is already queued for export. It will start as soon as the render worker is free.",
          queueState: existingRender.state,
        },
        { status: 409 },
      );
    }

    const exportEventId = newId();
    await Promise.all([
      clearClipRenderCancellation(id),
      db.collection(COLLECTIONS.clips).doc(id).update({
        status: "queued",
        error_message: null,
        active_render_id: exportEventId,
        render_cancelled_at: null,
        edit_data: updatedEditData,
      }),
      db.collection(COLLECTIONS.exportEvents).doc(exportEventId).set({
        id: exportEventId,
        user_id: auth.user.id,
        team_id: row.team_id,
        project_id: row.project_id,
        clip_id: row.clip_id,
        resolution: requestedResolution,
        aspect_ratio: requestedAspect,
        caption_style_id: updatedEditData.captions.style_id || row.caption_preset,
        created_at: nowIso(),
      }),
    ]);

    try {
      await addMediaRenderJob(
        "render",
        {
          projectId: row.project_id,
          clipId: row.clip_id,
          exportEventId,
          resolution: requestedResolution,
          aspectRatio: requestedAspect,
          timelineClip: timeline.clips[0],
        },
        { jobId: `render-${row.clip_id}-${exportEventId}` },
      );
    } catch (queueErr) {
      const errMsg =
        queueErr instanceof Error ? queueErr.message : "Failed to queue render";
      console.error(
        `[POST /api/clips/${row.clip_id}/render] Failed to queue render:`,
        queueErr instanceof Error ? queueErr.stack || queueErr.message : queueErr,
      );
      const userMsg = formatUserFriendlyError(errMsg, {
        context: "export",
      }).slice(0, 500);
      await Promise.all([
        db
          .collection(COLLECTIONS.clips)
          .doc(row.clip_id)
          .update({ status: "failed", error_message: userMsg })
          .catch(() => {}),
        db
          .collection(COLLECTIONS.exportEvents)
          .doc(exportEventId)
          .delete()
          .catch(() => {}),
      ]);
      return NextResponse.json({ error: userMsg }, { status: 503 });
    }

    return NextResponse.json({
      clipId: row.clip_id,
      projectId: row.project_id,
      resolution: requestedResolution,
      aspectRatio: requestedAspect,
      status: "queued",
      creditsCharged: 0,
    });
  } catch (err) {
    console.error("[POST /api/clips/[id]/render]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to queue render" },
      { status: 500 },
    );
  }
}

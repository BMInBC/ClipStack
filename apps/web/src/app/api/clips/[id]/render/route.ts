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
  generateAssCaptions,
  getPlanConfig,
  getResolutionDimensions,
  hasPlanFeature,
  type LayoutMode,
  normalizeClipEditData,
  normalizeClipSegments,
  renderRequestSchema,
  type WordToken,
} from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import { addMediaRenderJob } from "@/lib/redis";
import {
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

    const res = await pool.query<{
      clip_id: string;
      project_id: string;
      title: string;
      start_sec: string;
      end_sec: string;
      segments: ClipSegment[] | null;
      layout_mode: LayoutMode;
      crop_config: { xOffsetRatio?: number; autoTrack?: boolean } | null;
      caption_preset: string;
      edit_data: Partial<ClipEditData> | null;
      source_r2_key: string | null;
      proxy_r2_key: string | null;
      fps: string | null;
      duration_sec: string | null;
      width: number | null;
      height: number | null;
      team_id: string | null;
      user_brand_kit: Partial<BrandKit> | null;
      team_brand_kit: Partial<BrandKit> | null;
      words: WordToken[] | null;
    }>(
      `SELECT c.id AS clip_id,
              c.project_id,
              c.title,
              c.start_sec,
              c.end_sec,
              c.segments,
              c.layout_mode,
              c.crop_config,
              c.caption_preset,
              c.edit_data,
              p.source_r2_key,
              p.proxy_r2_key,
              p.fps,
              p.duration_sec,
              p.width,
              p.height,
              p.team_id,
              u.brand_kit AS user_brand_kit,
              t_team.brand_kit AS team_brand_kit,
              t.words
       FROM clips c
       JOIN projects p ON p.id = c.project_id
       JOIN users u ON u.id = p.user_id
       LEFT JOIN teams t_team ON t_team.id = p.team_id
       LEFT JOIN transcripts t ON t.project_id = p.id
       WHERE c.id = $1`,
      [id],
    );

    const row = res.rows[0];
    if (!row) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }

    const access = await resolveProjectAccess(auth.user.id, row.project_id);
    if (!access) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const roleErr = requireProjectRole(access.role, ["owner", "editor"]);
    if (roleErr) return roleErr;

    if (!row.source_r2_key) {
      return NextResponse.json(
        {
          error:
            "Original video was automatically deleted after 30 days on the Free plan. Re-upload the video or upgrade to Starter/Pro.",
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

    const { width: playResX, height: playResY } = getResolutionDimensions(
      requestedAspect,
      requestedResolution,
    );

    const assContent = generateAssCaptions({
      words,
      clipStartSec: startSec,
      clipEndSec: endSec,
      segments,
      brandKit,
      captionPreset: editData.captions.style_id || row.caption_preset,
      playResX,
      playResY,
    });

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

    await Promise.all([
      pool.query(
        "UPDATE clips SET status = 'queued', edit_data = $2::jsonb WHERE id = $1",
        [id, JSON.stringify(updatedEditData)],
      ),
      pool.query(
        `INSERT INTO export_events (user_id, team_id, project_id, clip_id, resolution, aspect_ratio)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          auth.user.id,
          row.team_id,
          row.project_id,
          row.clip_id,
          requestedResolution,
          requestedAspect,
        ],
      ),
    ]);

    try {
      await addMediaRenderJob("render", {
        projectId: row.project_id,
        clipId: row.clip_id,
        assContent,
        resolution: requestedResolution,
        aspectRatio: requestedAspect,
        timelineClip: timeline.clips[0],
      });
    } catch (queueErr) {
      await pool
        .query("UPDATE clips SET status = 'failed' WHERE id = $1", [
          row.clip_id,
        ])
        .catch(() => {});
      throw queueErr;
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

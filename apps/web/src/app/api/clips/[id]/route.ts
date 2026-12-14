import { NextResponse } from "next/server";
import {
  canUseAspectRatio,
  canUseExportResolution,
  CAPTION_PRESETS,
  type ClipEditData,
  type ClipSegment,
  clipUpdateSchema,
  getPlanConfig,
  hasPlanFeature,
  type LayoutMode,
  normalizeClipEditData,
  normalizeClipSegments,
  updateClipRangeMs,
} from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import { syncWebProjectEditTimeline } from "@/lib/timeline-sync";
import {
  requireProjectRole,
  resolveProjectAccess,
} from "@/lib/workspace";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const { id } = await context.params;
    const body = (await request.json()) as unknown;
    const parsed = clipUpdateSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid clip update payload", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const existingRes = await pool.query<{
      id: string;
      project_id: string;
      title: string;
      start_sec: string;
      end_sec: string;
      segments: ClipSegment[] | null;
      layout_mode: LayoutMode;
      crop_config: { xOffsetRatio?: number; autoTrack?: boolean } | null;
      caption_preset: string;
      edit_data: Partial<ClipEditData> | null;
    }>(
      `SELECT id, project_id, title, start_sec, end_sec, segments, layout_mode, crop_config, caption_preset, edit_data
       FROM clips
       WHERE id = $1`,
      [id],
    );

    const current = existingRes.rows[0];
    if (!current) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }

    const access = await resolveProjectAccess(auth.user.id, current.project_id);
    if (!access) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const roleErr = requireProjectRole(access.role, ["owner", "editor"]);
    if (roleErr) return roleErr;

    const updates = parsed.data;
    const plan = access.effectivePlanTier;
    const planLabel = getPlanConfig(plan).label;

    if (
      updates.aspect_ratio !== undefined &&
      !canUseAspectRatio(plan, updates.aspect_ratio)
    ) {
      return NextResponse.json(
        {
          error: `Aspect ratio ${updates.aspect_ratio} requires Starter or Pro plan (current: ${planLabel}).`,
        },
        { status: 403 },
      );
    }

    if (
      updates.resolution !== undefined &&
      !canUseExportResolution(plan, updates.resolution)
    ) {
      return NextResponse.json(
        {
          error: `Resolution ${updates.resolution.toUpperCase()} is not available on the ${planLabel} plan.`,
        },
        { status: 403 },
      );
    }

    if (
      updates.moving_subject_track === true &&
      !hasPlanFeature(plan, "moving_subject_tracking")
    ) {
      return NextResponse.json(
        {
          error: "Moving-subject tracking is available on the Pro plan only.",
        },
        { status: 403 },
      );
    }

    const nextStyleId = updates.style_id ?? updates.caption_preset;
    if (
      nextStyleId !== undefined &&
      !(nextStyleId in CAPTION_PRESETS) &&
      !hasPlanFeature(plan, "brand_kits")
    ) {
      return NextResponse.json(
        {
          error: "Custom Brand Kit caption styles require Starter or Pro plan.",
        },
        { status: 403 },
      );
    }

    const currentStartSec = Number.parseFloat(current.start_sec);
    const currentEndSec = Number.parseFloat(current.end_sec);
    const currentSegments = normalizeClipSegments(
      currentStartSec,
      currentEndSec,
      current.segments,
    );

    let nextEditData = normalizeClipEditData({
      raw: current.edit_data,
      startSec: currentStartSec,
      endSec: currentEndSec,
      segments: currentSegments,
      layoutMode: current.layout_mode,
      xOffsetRatio: current.crop_config?.xOffsetRatio,
      autoTrack: current.crop_config?.autoTrack,
      captionPreset: current.caption_preset,
    });

    let nextSegments = [...currentSegments];
    let nextStartSec = currentStartSec;
    let nextEndSec = currentEndSec;

    if (updates.segments !== undefined) {
      nextSegments = updates.segments;
      nextStartSec =
        updates.start_sec ?? Math.min(...updates.segments.map((s) => s.start_sec));
      nextEndSec =
        updates.end_sec ?? Math.max(...updates.segments.map((s) => s.end_sec));
      nextEditData = {
        ...nextEditData,
        source_range: {
          start_ms: Math.round(nextStartSec * 1000),
          end_ms: Math.round(nextEndSec * 1000),
        },
        segments: nextSegments.map((s) => ({
          start_ms: Math.round(s.start_sec * 1000),
          end_ms: Math.round(s.end_sec * 1000),
        })),
      };
    } else if (
      updates.start_ms !== undefined ||
      updates.end_ms !== undefined
    ) {
      const targetIdx = Math.min(
        Math.max(0, updates.segment_index ?? 0),
        nextEditData.segments.length - 1,
      );
      const targetSegMs = nextEditData.segments[targetIdx] ?? {
        start_ms: Math.round(currentStartSec * 1000),
        end_ms: Math.round(currentEndSec * 1000),
      };
      const startMs = updates.start_ms ?? targetSegMs.start_ms;
      const endMs = updates.end_ms ?? targetSegMs.end_ms;
      if (endMs <= startMs) {
        return NextResponse.json(
          { error: "end_ms must be greater than start_ms" },
          { status: 400 },
        );
      }
      nextEditData = updateClipRangeMs(nextEditData, startMs, endMs, targetIdx);
      nextSegments = nextEditData.segments.map((s) => ({
        start_sec: Number((s.start_ms / 1000).toFixed(3)),
        end_sec: Number((s.end_ms / 1000).toFixed(3)),
      }));
      nextStartSec = Number((nextEditData.source_range.start_ms / 1000).toFixed(3));
      nextEndSec = Number((nextEditData.source_range.end_ms / 1000).toFixed(3));
    } else if (
      updates.start_sec !== undefined ||
      updates.end_sec !== undefined
    ) {
      const s = updates.start_sec ?? currentStartSec;
      const e = updates.end_sec ?? currentEndSec;
      if (e <= s) {
        return NextResponse.json(
          { error: "end_sec must be greater than start_sec" },
          { status: 400 },
        );
      }
      nextStartSec = s;
      nextEndSec = e;
      nextSegments = [{ start_sec: s, end_sec: e }];
      nextEditData = updateClipRangeMs(
        nextEditData,
        Math.round(s * 1000),
        Math.round(e * 1000),
        0,
      );
    }

    const nextLayoutMode = updates.layout_mode ?? current.layout_mode;
    const nextAspect = updates.aspect_ratio ?? nextEditData.output.aspect;
    const nextResolution = updates.resolution ?? nextEditData.output.resolution;

    const mergedCrops = { ...nextEditData.reframe.crops };
    if (updates.crop_by_aspect) {
      for (const ar of ["9:16", "1:1", "16:9"] as const) {
        const box = updates.crop_by_aspect[ar];
        if (box) {
          mergedCrops[ar] = {
            x: box.x,
            y: box.y,
            ...(box.scale !== undefined ? { scale: box.scale } : {}),
          };
        }
      }
    }
    if (updates.crop_config?.xOffsetRatio !== undefined) {
      mergedCrops[nextAspect] = {
        ...mergedCrops[nextAspect],
        x: updates.crop_config.xOffsetRatio,
      };
    }

    const nextAutoTrack =
      updates.crop_config?.autoTrack ?? nextEditData.reframe.auto_track;
    const nextMovingTrack =
      updates.moving_subject_track ?? nextEditData.reframe.moving_subject_track;

    const nextCropConfig = {
      xOffsetRatio: mergedCrops[nextAspect].x,
      autoTrack: nextMovingTrack ? false : nextAutoTrack,
    };

    const nextCaptionPreset = nextStyleId ?? current.caption_preset;

    nextEditData = {
      ...nextEditData,
      output: {
        aspect: nextAspect,
        ...(nextResolution ? { resolution: nextResolution } : {}),
        layout_mode: nextLayoutMode,
      },
      reframe: {
        ...nextEditData.reframe,
        crops: mergedCrops,
        auto_track: nextMovingTrack ? false : nextAutoTrack,
        moving_subject_track: nextMovingTrack,
      },
      captions: {
        style_id: nextCaptionPreset,
      },
    };

    const nextTitle = updates.title ?? current.title;

    const res = await pool.query(
      `UPDATE clips
       SET title = $1,
           start_sec = $2,
           end_sec = $3,
           segments = $4::jsonb,
           layout_mode = $5,
           crop_config = $6::jsonb,
           caption_preset = $7,
           edit_data = $8::jsonb
       WHERE id = $9
       RETURNING id, project_id, title, hook_reason, start_sec, end_sec,
                 segments, layout_mode, crop_config, caption_preset, edit_data,
                 status, output_r2_key, srt_r2_key, created_at`,
      [
        nextTitle,
        nextStartSec,
        nextEndSec,
        JSON.stringify(nextSegments),
        nextLayoutMode,
        JSON.stringify(nextCropConfig),
        nextCaptionPreset,
        JSON.stringify(nextEditData),
        id,
      ],
    );

    const clip = res.rows[0];
    if (!clip) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }

    await syncWebProjectEditTimeline(current.project_id);

    const startSec = Number(clip.start_sec);
    const endSec = Number(clip.end_sec);
    return NextResponse.json({
      clip: {
        ...clip,
        start_sec: startSec,
        end_sec: endSec,
        segments: normalizeClipSegments(startSec, endSec, clip.segments),
      },
    });
  } catch (err) {
    console.error("[PATCH /api/clips/[id]]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to update clip" },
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
    const lookup = await pool.query<{ project_id: string }>(
      "SELECT project_id FROM clips WHERE id = $1",
      [id],
    );
    const clipRow = lookup.rows[0];
    if (!clipRow) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }

    const access = await resolveProjectAccess(auth.user.id, clipRow.project_id);
    if (!access) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const roleErr = requireProjectRole(access.role, ["owner", "editor"]);
    if (roleErr) return roleErr;

    await pool.query("DELETE FROM clips WHERE id = $1", [id]);
    await syncWebProjectEditTimeline(clipRow.project_id);

    return NextResponse.json({ deletedId: id });
  } catch (err) {
    console.error("[DELETE /api/clips/[id]]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to delete clip" },
      { status: 500 },
    );
  }
}

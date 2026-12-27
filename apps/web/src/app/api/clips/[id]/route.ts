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
  normalizeCutTransitions,
  updateClipRangeMs,
} from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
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

    const clipSnap = await db.collection(COLLECTIONS.clips).doc(id).get();
    if (!clipSnap.exists) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const cData = clipSnap.data() as Record<string, unknown>;
    const projectId = String(cData.project_id ?? "");
    const projSnap = await db.collection(COLLECTIONS.projects).doc(projectId).get();
    if (!projSnap.exists) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const current = {
      id: clipSnap.id,
      project_id: projectId,
      title: String(cData.title ?? ""),
      start_sec: String(cData.start_sec ?? "0"),
      end_sec: String(cData.end_sec ?? "0"),
      segments: (Array.isArray(cData.segments) ? cData.segments : null) as ClipSegment[] | null,
      layout_mode: (cData.layout_mode as LayoutMode) || "crop_9_16",
      crop_config: (cData.crop_config as { xOffsetRatio?: number; autoTrack?: boolean } | null) ?? null,
      caption_preset: String(cData.caption_preset ?? "karaoke_lime"),
      edit_data: (cData.edit_data as Partial<ClipEditData> | null) ?? null,
      project_duration_sec:
        projSnap.data()?.duration_sec !== null &&
        projSnap.data()?.duration_sec !== undefined
          ? String(projSnap.data()!.duration_sec)
          : null,
    };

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
    const maxDurationSec =
      current.project_duration_sec !== null
        ? Number.parseFloat(current.project_duration_sec)
        : null;
    const hasMaxDuration =
      maxDurationSec !== null && Number.isFinite(maxDurationSec) && maxDurationSec > 0;

    if (updates.reset_boundaries) {
      const origSegs =
        nextEditData.original_segments && nextEditData.original_segments.length > 0
          ? nextEditData.original_segments
          : nextEditData.segments;
      nextSegments = origSegs.map((s) => ({
        start_sec: Number((s.start_ms / 1000).toFixed(3)),
        end_sec: Number((s.end_ms / 1000).toFixed(3)),
      }));
      nextStartSec = Math.min(...nextSegments.map((s) => s.start_sec));
      nextEndSec = Math.max(...nextSegments.map((s) => s.end_sec));
      nextEditData = {
        ...nextEditData,
        source_range: {
          start_ms: Math.round(nextStartSec * 1000),
          end_ms: Math.round(nextEndSec * 1000),
        },
        segments: origSegs.map((s) => ({ ...s })),
      };
    } else if (updates.segments !== undefined) {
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
          ...(typeof s.start_word_idx === "number"
            ? { start_word_idx: s.start_word_idx }
            : {}),
          ...(typeof s.end_word_idx === "number"
            ? { end_word_idx: s.end_word_idx }
            : {}),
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

    // Validate all segments are within [0, sourceDurationSec] and start < end
    for (const seg of nextSegments) {
      if (
        !Number.isFinite(seg.start_sec) ||
        !Number.isFinite(seg.end_sec) ||
        seg.start_sec < 0 ||
        seg.end_sec <= seg.start_sec
      ) {
        return NextResponse.json(
          { error: "Clip boundaries must have start < end and start >= 0." },
          { status: 400 },
        );
      }
      if (hasMaxDuration && seg.end_sec > maxDurationSec! + 0.25) {
        return NextResponse.json(
          {
            error: `Clip end (${seg.end_sec.toFixed(2)}s) exceeds source video duration (${maxDurationSec!.toFixed(2)}s).`,
          },
          { status: 400 },
        );
      }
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
      transitions: normalizeCutTransitions(
        updates.transitions ?? nextEditData.transitions,
        nextSegments.length,
      ),
    };

    const nextTitle = updates.title ?? current.title;

    const clipRef = db.collection(COLLECTIONS.clips).doc(id);
    await clipRef.update({
      title: nextTitle,
      start_sec: nextStartSec,
      end_sec: nextEndSec,
      segments: nextSegments,
      layout_mode: nextLayoutMode,
      crop_config: nextCropConfig,
      caption_preset: nextCaptionPreset,
      edit_data: nextEditData,
    });
    const updatedSnap = await clipRef.get();
    const clip: Record<string, unknown> | null = updatedSnap.exists
      ? { id: updatedSnap.id, ...(updatedSnap.data() as Record<string, unknown>) }
      : null;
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
        segments: normalizeClipSegments(
          startSec,
          endSec,
          clip.segments as ClipSegment[] | null,
        ),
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
    const clipRef = db.collection(COLLECTIONS.clips).doc(id);
    const snap = await clipRef.get();
    if (!snap.exists) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const projectId = String(snap.data()?.project_id ?? "");

    const access = await resolveProjectAccess(auth.user.id, projectId);
    if (!access) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const roleErr = requireProjectRole(access.role, ["owner", "editor"]);
    if (roleErr) return roleErr;

    await clipRef.delete();
    await syncWebProjectEditTimeline(projectId);

    return NextResponse.json({ deletedId: id });
  } catch (err) {
    console.error("[DELETE /api/clips/[id]]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to delete clip" },
      { status: 500 },
    );
  }
}

import { NextResponse } from "next/server";
import {
  hasPlanFeature,
  manualClipCreateSchema,
  normalizeClipEditData,
  normalizeClipSegments,
} from "@clipstack/shared";
import { newId, nowIso } from "@clipstack/shared/firestore";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import { syncWebProjectEditTimeline } from "@/lib/timeline-sync";
import {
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
    const access = await resolveProjectAccess(auth.user.id, id);
    if (!access) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const roleErr = requireProjectRole(access.role, ["owner", "editor"]);
    if (roleErr) return roleErr;

    const body = (await request.json()) as unknown;
    const parsed = manualClipCreateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error:
            parsed.error.issues[0]?.message ||
            "Invalid manual clip payload",
          details: parsed.error.flatten(),
        },
        { status: 400 },
      );
    }

    const maxSec =
      access.project.duration_sec !== null
        ? Number(access.project.duration_sec)
        : null;

    const clampSec = (val: number) => {
      const floored = Math.max(0, val);
      return Number(
        (maxSec !== null ? Math.min(maxSec, floored) : floored).toFixed(3),
      );
    };

    const rawSegments = parsed.data.segments?.map((seg) => ({
      ...seg,
      start_sec: clampSec(seg.start_sec),
      end_sec: clampSec(seg.end_sec),
    }));

    const startSec = clampSec(
      rawSegments && rawSegments.length > 0
        ? Math.min(...rawSegments.map((s) => s.start_sec))
        : parsed.data.start_sec,
    );
    const endSec = clampSec(
      rawSegments && rawSegments.length > 0
        ? Math.max(...rawSegments.map((s) => s.end_sec))
        : parsed.data.end_sec,
    );

    if (
      endSec <= startSec + 0.5 ||
      (rawSegments && rawSegments.some((s) => s.end_sec <= s.start_sec))
    ) {
      return NextResponse.json(
        { error: "Clip must be at least 0.5 seconds long within video bounds." },
        { status: 400 },
      );
    }

    const segments = normalizeClipSegments(startSec, endSec, rawSegments);
    const title = parsed.data.title?.trim() || "Manual Clip";
    const hookReason =
      parsed.data.hook_reason?.trim() || "Manually selected from transcript";
    const layoutMode = "crop_9_16" as const;
    const cropConfig = { xOffsetRatio: 0.5, autoTrack: true };
    const captionPreset = "karaoke_lime";

    const editData = normalizeClipEditData({
      raw: null,
      startSec,
      endSec,
      segments,
      layoutMode,
      xOffsetRatio: cropConfig.xOffsetRatio,
      autoTrack: cropConfig.autoTrack,
      captionPreset,
    });

    const clipId = newId();
    const inserted = {
      id: clipId,
      project_id: id,
      title,
      hook_reason: hookReason,
      start_sec: startSec,
      end_sec: endSec,
      segments,
      layout_mode: layoutMode,
      crop_config: cropConfig,
      caption_preset: captionPreset,
      category: null,
      edit_data: editData,
      status: "draft",
      output_r2_key: null,
      srt_r2_key: null,
      created_at: nowIso(),
    };

    await db.collection(COLLECTIONS.clips).doc(clipId).set(inserted);
    await syncWebProjectEditTimeline(id);

    const viralityAllowed = hasPlanFeature(
      access.effectivePlanTier,
      "virality_score",
    );
    const packagingAllowed = hasPlanFeature(
      access.effectivePlanTier,
      "packaging_tool",
    );

    const gatedEditData = {
      ...editData,
      score: viralityAllowed ? editData.score : null,
      packaging: packagingAllowed ? editData.packaging : null,
    };

    return NextResponse.json(
      {
        clip: {
          ...inserted,
          start_sec: startSec,
          end_sec: endSec,
          segments,
          edit_data: gatedEditData,
          score_locked: !viralityAllowed,
          packaging_locked: !packagingAllowed,
          output_url: null,
          preview_url: null,
          srt_url: null,
        },
      },
      { status: 201 },
    );
  } catch (err) {
    console.error("[POST /api/projects/[id]/clips]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to create clip" },
      { status: 500 },
    );
  }
}

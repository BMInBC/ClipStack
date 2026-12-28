import { NextResponse } from "next/server";
import {
  type AspectRatio,
  type ClipEditData,
  type ClipSegment,
  isSplitScreenPlanFresh,
  normalizeClipEditData,
  normalizeClipSegments,
} from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import { addMediaFastJob } from "@/lib/redis";
import { requireProjectRole, resolveProjectAccess } from "@/lib/workspace";

/**
 * Queues background Split Screen face detection so the studio preview shows
 * the exact same face-positioned panels, single-person fallbacks, and Fit+Blur
 * sections that the worker will render.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    if (process.env.DISABLE_SMART_SPLIT_SCREEN === "true") {
      return NextResponse.json({ queued: false, disabled: true });
    }

    const { id } = await context.params;
    const rawBody = (await request.json().catch(() => ({}))) as {
      force?: boolean;
      aspectRatio?: AspectRatio;
    };

    const clipSnap = await db.collection(COLLECTIONS.clips).doc(id).get();
    if (!clipSnap.exists) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const cData = clipSnap.data() as Record<string, unknown>;
    const projectId = String(cData.project_id ?? "");

    const access = await resolveProjectAccess(auth.user.id, projectId);
    if (!access) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const roleErr = requireProjectRole(access.role, ["owner", "editor"]);
    if (roleErr) return roleErr;

    const startSec = Number.parseFloat(String(cData.start_sec ?? "0"));
    const endSec = Number.parseFloat(String(cData.end_sec ?? "0"));
    const segments = normalizeClipSegments(
      startSec,
      endSec,
      Array.isArray(cData.segments) ? (cData.segments as ClipSegment[]) : null,
    );
    const editData = normalizeClipEditData({
      raw: (cData.edit_data as Partial<ClipEditData> | null) ?? null,
      startSec,
      endSec,
      segments,
      layoutMode: (cData.layout_mode as "crop_9_16" | "fit_blur" | "split_screen") || "split_screen",
      captionPreset: String(cData.caption_preset ?? "karaoke_lime"),
    });

    const aspectRatio: AspectRatio =
      rawBody.aspectRatio === "1:1" || rawBody.aspectRatio === "16:9" || rawBody.aspectRatio === "9:16"
        ? rawBody.aspectRatio
        : editData.output.aspect ?? "9:16";

    if (
      !rawBody.force &&
      isSplitScreenPlanFresh(editData.reframe.split_screen_plan, aspectRatio, segments)
    ) {
      return NextResponse.json({
        queued: false,
        plan: editData.reframe.split_screen_plan,
      });
    }

    await addMediaFastJob(
      "compute_split_screen",
      {
        projectId,
        clipId: id,
        aspectRatio,
        force: Boolean(rawBody.force),
      },
      { attempts: 1 },
    );

    return NextResponse.json({ queued: true });
  } catch (err) {
    console.error("[POST /api/clips/[id]/split-screen-plan]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to queue Split Screen detection" },
      { status: 500 },
    );
  }
}

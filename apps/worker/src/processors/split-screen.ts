import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AspectRatio,
  ClipEditData,
  ClipSegment,
  ComputeSplitScreenJobPayload,
  LayoutMode,
  SplitScreenPlan,
} from "@clipstack/shared";
import {
  isSplitScreenPlanFresh,
  normalizeClipEditData,
  normalizeClipSegments,
} from "@clipstack/shared";
import { COLLECTIONS } from "@clipstack/shared/firestore";
import { downloadObjectToFile } from "@clipstack/shared/storage";
import { db } from "../db.js";
import { computeSplitScreenPlanForClip } from "../face-tracker.js";
import { runFfprobe } from "../ffmpeg.js";
import { publishProjectEvent } from "../redis.js";

/**
 * Computes and persists steady, face-tracked Split Screen shot plans before
 * rendering so the studio preview matches the final export.
 * Downloads the lightweight 480p proxy (falls back to source if unavailable).
 */
export async function processComputeSplitScreenJob(
  payload: ComputeSplitScreenJobPayload,
): Promise<SplitScreenPlan | null> {
  const { projectId, clipId } = payload;
  if (process.env.DISABLE_SMART_SPLIT_SCREEN === "true") {
    return null;
  }

  const workDir = path.join(
    os.tmpdir(),
    "jobs",
    `split-plan-${clipId}-${Date.now()}`,
  );

  try {
    const [clipSnap, projectSnap] = await Promise.all([
      db.collection(COLLECTIONS.clips).doc(clipId).get(),
      db.collection(COLLECTIONS.projects).doc(projectId).get(),
    ]);
    if (!clipSnap.exists || !projectSnap.exists) return null;

    const cData = clipSnap.data() as Record<string, unknown>;
    const pData = projectSnap.data() as Record<string, unknown>;
    if (String(cData.project_id ?? "") !== projectId) return null;

    const editData = normalizeClipEditData({
      raw: (cData.edit_data as Partial<ClipEditData> | null) ?? null,
      startSec: Number.parseFloat(String(cData.start_sec ?? "0")),
      endSec: Number.parseFloat(String(cData.end_sec ?? "0")),
      segments: (Array.isArray(cData.segments) ? cData.segments : null) as ClipSegment[] | null,
      layoutMode: (cData.layout_mode as LayoutMode) || "crop_9_16",
      captionPreset: String(cData.caption_preset ?? "karaoke_lime"),
    });

    const aspectRatio: AspectRatio =
      payload.aspectRatio ?? editData.output.aspect ?? "9:16";
    const segments = normalizeClipSegments(
      Number.parseFloat(String(cData.start_sec ?? "0")),
      Number.parseFloat(String(cData.end_sec ?? "0")),
      Array.isArray(cData.segments) ? (cData.segments as ClipSegment[]) : null,
    );

    if (
      !payload.force &&
      isSplitScreenPlanFresh(
        editData.reframe.split_screen_plan,
        aspectRatio,
        segments,
      )
    ) {
      await publishProjectEvent({
        type: "clip.split_screen_plan",
        projectId,
        clipId,
        status: "ready",
        timestamp: new Date().toISOString(),
      }).catch(() => {});
      return editData.reframe.split_screen_plan;
    }

    const mediaKey =
      (typeof pData.proxy_r2_key === "string" && pData.proxy_r2_key) ||
      (typeof pData.source_r2_key === "string" && pData.source_r2_key) ||
      null;
    if (!mediaKey) {
      throw new Error("No proxy or source video available for Split Screen face detection.");
    }

    await publishProjectEvent({
      type: "clip.split_screen_plan",
      projectId,
      clipId,
      status: "computing",
      timestamp: new Date().toISOString(),
    }).catch(() => {});

    await mkdir(workDir, { recursive: true });
    const videoPath = path.join(workDir, "media.mp4");
    await downloadObjectToFile(mediaKey, videoPath);

    const probed = await runFfprobe(videoPath);
    const sourceWidth =
      probed.width > 0 ? probed.width : Number(pData.width ?? 1920) || 1920;
    const sourceHeight =
      probed.height > 0 ? probed.height : Number(pData.height ?? 1080) || 1080;

    const startedAt = Date.now();
    const plan = await computeSplitScreenPlanForClip({
      videoPath,
      sourceWidth,
      sourceHeight,
      aspectRatio,
      segments,
      fps: 2,
      holdSec: 1.5,
    });
    const elapsedMs = Date.now() - startedAt;
    console.log(
      `[worker:split-screen] clip=${clipId} aspect=${aspectRatio} shots=${plan.shots.length} (${plan.shots.map((s) => `${s.layout}:${(s.end_sec - s.start_sec).toFixed(1)}s`).join(", ")}) in ${elapsedMs}ms`,
    );

    // Save inside a transaction so concurrent edits (title, captions, etc.) are preserved
    const clipRef = db.collection(COLLECTIONS.clips).doc(clipId);
    await db.runTransaction(async (tx) => {
      const latest = await tx.get(clipRef);
      if (!latest.exists) return;
      const latestData = latest.data() as Record<string, unknown>;
      const latestEdit = (latestData.edit_data as Partial<ClipEditData> | null) ?? {};
      const latestReframe = latestEdit.reframe ?? editData.reframe;
      tx.update(clipRef, {
        edit_data: {
          ...latestEdit,
          reframe: {
            ...latestReframe,
            split_screen_plan: plan,
          },
        },
      });
    });

    await publishProjectEvent({
      type: "clip.split_screen_plan",
      projectId,
      clipId,
      status: "ready",
      timestamp: new Date().toISOString(),
    }).catch(() => {});

    return plan;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(
      `[worker:split-screen] Failed to compute Split Screen plan for clip ${clipId}:`,
      msg,
    );
    await publishProjectEvent({
      type: "clip.split_screen_plan",
      projectId,
      clipId,
      status: "failed",
      errorMessage: msg.slice(0, 300),
      timestamp: new Date().toISOString(),
    }).catch(() => {});
    return null;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CropKeyframe, TrackFacesJobPayload } from "@clipstack/shared";
import { COLLECTIONS, nowIso } from "@clipstack/shared/firestore";
import {
  downloadObjectToFile,
  faceTrackBlobKey,
  putJsonToS3,
} from "@clipstack/shared/storage";
import { db } from "../db.js";
import { trackSpeakerInVideo } from "../face-tracker.js";

/**
 * Compute lightweight preview face-tracking keyframes in the background and
 * store them in R2 (avoids Firestore's 1 MiB doc cap and egress fees).
 */
export async function processTrackFacesJob(
  payload: TrackFacesJobPayload,
): Promise<void> {
  const { projectId } = payload;
  const workDir = path.join(os.tmpdir(), "jobs", `track-faces-${projectId}-${Date.now()}`);

  try {
    const snap = await db.collection(COLLECTIONS.projects).doc(projectId).get();
    if (!snap.exists) return;
    const project = snap.data() as Record<string, unknown>;
    const proxyKey =
      typeof project.proxy_r2_key === "string" ? project.proxy_r2_key : null;
    if (!proxyKey) return;

    const width = Number(project.width ?? 0) || 0;
    const height = Number(project.height ?? 0) || 0;
    if (width <= 0 || height <= 0 || width / Math.max(1, height) <= 0.62) {
      return;
    }

    const durationSec = Number.parseFloat(String(project.duration_sec ?? "0")) || 0;
    await mkdir(workDir, { recursive: true });
    const proxyPath = path.join(workDir, "proxy.mp4");
    await downloadObjectToFile(proxyKey, proxyPath);

    const fps = durationSec <= 300 ? 1 : durationSec <= 1200 ? 0.5 : 0.25;
    const faceTrack: CropKeyframe[] = await trackSpeakerInVideo({
      videoPath: proxyPath,
      sourceWidth: width,
      sourceHeight: height,
      fps,
    });

    if (faceTrack.length > 0) {
      const key = faceTrackBlobKey(projectId);
      await putJsonToS3(key, faceTrack);
      await db.collection(COLLECTIONS.projects).doc(projectId).update({
        face_track_r2_key: key,
        updated_at: nowIso(),
      });
    }
  } catch (err) {
    console.warn(
      `[worker:track-faces] Preview face tracking skipped for project ${projectId}:`,
      err instanceof Error ? err.message : String(err),
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CropKeyframe, TrackFacesJobPayload } from "@clipstack/shared";
import { downloadObjectToFile } from "@clipstack/shared/storage";
import { ensureWorkerSchema, pool } from "../db.js";
import { trackSpeakerInVideo } from "../face-tracker.js";

/**
 * Compute lightweight preview face-tracking keyframes in the background so
 * ingest never blocks transcription or clip finding. Export renders always
 * compute their own per-clip tracking.
 */
export async function processTrackFacesJob(
  payload: TrackFacesJobPayload,
): Promise<void> {
  const { projectId } = payload;
  const workDir = path.join(os.tmpdir(), "jobs", `track-faces-${projectId}-${Date.now()}`);

  try {
    await ensureWorkerSchema();
    const res = await pool.query<{
      proxy_r2_key: string | null;
      width: number | null;
      height: number | null;
      duration_sec: string | null;
    }>(
      `SELECT proxy_r2_key, width, height, duration_sec
       FROM projects
       WHERE id = $1`,
      [projectId],
    );

    const project = res.rows[0];
    if (!project?.proxy_r2_key) return;

    const width = project.width ?? 0;
    const height = project.height ?? 0;
    if (width <= 0 || height <= 0 || width / Math.max(1, height) <= 0.62) {
      return;
    }

    const durationSec = Number.parseFloat(project.duration_sec ?? "0") || 0;
    await mkdir(workDir, { recursive: true });
    const proxyPath = path.join(workDir, "proxy.mp4");
    await downloadObjectToFile(project.proxy_r2_key, proxyPath);

    const fps = durationSec <= 300 ? 1 : durationSec <= 1200 ? 0.5 : 0.25;
    const faceTrack: CropKeyframe[] = await trackSpeakerInVideo({
      videoPath: proxyPath,
      sourceWidth: width,
      sourceHeight: height,
      fps,
    });

    if (faceTrack.length > 0) {
      await pool.query(
        "UPDATE projects SET face_track = $1::jsonb WHERE id = $2",
        [JSON.stringify(faceTrack), projectId],
      );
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

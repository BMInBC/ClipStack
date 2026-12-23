import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildProjectEditTimeline,
  type CropKeyframe,
  type IngestJobPayload,
} from "@clipstack/shared";
import { downloadObjectToFile, uploadFileToS3 } from "@clipstack/shared/storage";
import { checkProjectCreditBalanceBeforeAnalysis } from "../credits.js";
import { ensureWorkerSchema, pool } from "../db.js";
import { trackSpeakerInVideo } from "../face-tracker.js";
import { runFfmpeg, runFfprobe } from "../ffmpeg.js";
import { mediaFastQueue, publishProjectEvent } from "../redis.js";

const MAX_DURATION_SEC = Number.parseInt(
  process.env.MAX_VIDEO_DURATION_SEC || "10800",
  10,
);

export async function processIngestJob(payload: IngestJobPayload): Promise<void> {
  const { projectId } = payload;
  const workDir = path.join(os.tmpdir(), "jobs", `ingest-${projectId}`);

  try {
    await ensureWorkerSchema();
    const projectRes = await pool.query<{
      id: string;
      source_r2_key: string;
    }>("SELECT id, source_r2_key FROM projects WHERE id = $1", [projectId]);

    const project = projectRes.rows[0];
    if (!project) {
      throw new Error(`Project not found: ${projectId}`);
    }

    const emitIngestProgress = async (percent: number, stageLabel: string) => {
      await publishProjectEvent({
        type: "project.status",
        projectId,
        status: "ingesting",
        percent: Math.min(100, Math.max(0, Math.round(percent))),
        stageLabel,
        timestamp: new Date().toISOString(),
      }).catch(() => {});
    };

    await pool.query(
      "UPDATE projects SET status = 'ingesting', error_message = NULL WHERE id = $1",
      [projectId],
    );
    await emitIngestProgress(5, "Downloading source video...");

    await mkdir(workDir, { recursive: true });
    const sourcePath = path.join(workDir, "source");
    const proxyPath = path.join(workDir, "proxy.mp4");
    const audioPath = path.join(workDir, "audio.mp3");

    let lastDownloadEmit = 5;
    await downloadObjectToFile(
      project.source_r2_key,
      sourcePath,
      (loaded, total) => {
        const pct = 5 + Math.round((loaded / Math.max(1, total)) * 11);
        if (pct > lastDownloadEmit) {
          lastDownloadEmit = pct;
          void emitIngestProgress(pct, "Downloading source video...");
        }
      },
    );

    await emitIngestProgress(16, "Probing video metadata...");
    const probe = await runFfprobe(sourcePath);
    if (probe.durationSec > MAX_DURATION_SEC) {
      throw new Error(
        `Video duration (${Math.round(probe.durationSec)}s) exceeds maximum allowed (${MAX_DURATION_SEC}s).`,
      );
    }

    // Generate 480p H.264 browser proxy with live progress updates
    await emitIngestProgress(20, "Encoding 480p proxy...");
    let lastProxyEmit = 20;
    const totalUs = Math.max(1, probe.durationSec * 1_000_000);
    await runFfmpeg({
      args: [
        "-y",
        "-i",
        sourcePath,
        "-vf",
        "scale=-2:480",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "26",
        "-g",
        "15",
        "-keyint_min",
        "15",
        "-bf",
        "0",
        "-sc_threshold",
        "0",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "96k",
        "-movflags",
        "+faststart",
        "-progress",
        "pipe:1",
        proxyPath,
      ],
      timeoutMs: 25 * 60 * 1000,
      onProgressUs: (outTimeUs) => {
        const pct = Math.min(68, 20 + Math.round((outTimeUs / totalUs) * 48));
        if (pct >= lastProxyEmit + 4) {
          lastProxyEmit = pct;
          void emitIngestProgress(pct, "Encoding 480p proxy...");
        }
      },
    });

    // Extract 16 kHz mono MP3 audio for Whisper transcription
    await emitIngestProgress(72, "Extracting 16 kHz audio...");
    await runFfmpeg({
      args: [
        "-y",
        "-i",
        sourcePath,
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-b:a",
        "24k",
        audioPath,
      ],
      timeoutMs: 10 * 60 * 1000,
    });

    const proxyKey = `proxies/${projectId}/proxy.mp4`;
    const audioKey = `audio/${projectId}/audio.mp3`;

    await emitIngestProgress(82, "Uploading proxy & audio...");
    await Promise.all([
      uploadFileToS3(proxyKey, proxyPath, "video/mp4"),
      uploadFileToS3(audioKey, audioPath, "audio/mpeg"),
    ]);

    await emitIngestProgress(90, "Tracking speaker framing...");

    let faceTrack: CropKeyframe[] = [];
    if (probe.width / Math.max(1, probe.height) > 0.62) {
      try {
        faceTrack = await trackSpeakerInVideo({
          videoPath: proxyPath,
          sourceWidth: probe.width,
          sourceHeight: probe.height,
          fps: probe.durationSec <= 600 ? 3 : probe.durationSec <= 1800 ? 2 : 1,
        });
      } catch (trackErr) {
        console.warn(
          `[worker:ingest] Face tracking skipped for project ${projectId}:`,
          trackErr instanceof Error ? trackErr.message : String(trackErr),
        );
      }
    }

    const initialTimeline = buildProjectEditTimeline({
      source: {
        original: project.source_r2_key,
        proxy: proxyKey,
        fps: probe.fps,
        durationSec: probe.durationSec,
        width: probe.width,
        height: probe.height,
      },
      clips: [],
    });

    // Pre-analysis credit balance verification (rejects cleanly before Whisper/LLM)
    await checkProjectCreditBalanceBeforeAnalysis(projectId, probe.durationSec);

    await pool.query(
      `UPDATE projects
       SET proxy_r2_key = $1,
           audio_r2_key = $2,
           duration_sec = $3,
           fps = $4,
           width = $5,
           height = $6,
           face_track = $7::jsonb,
           edit_timeline = $8::jsonb,
           status = 'transcribing',
           error_message = NULL
       WHERE id = $9`,
      [
        proxyKey,
        audioKey,
        probe.durationSec,
        probe.fps,
        probe.width,
        probe.height,
        JSON.stringify(faceTrack),
        JSON.stringify(initialTimeline),
        projectId,
      ],
    );

    await publishProjectEvent({
      type: "project.status",
      projectId,
      status: "transcribing",
      percent: 5,
      stageLabel: "Starting Whisper transcription...",
      timestamp: new Date().toISOString(),
    });

    await mediaFastQueue.add("transcribe", { projectId });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await pool.query(
      "UPDATE projects SET status = 'failed', error_message = $1 WHERE id = $2",
      [message.slice(0, 1000), projectId],
    );
    await publishProjectEvent({
      type: "project.status",
      projectId,
      status: "failed",
      errorMessage: message,
      timestamp: new Date().toISOString(),
    });
    throw err;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

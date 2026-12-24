import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildProjectEditTimeline,
  type IngestJobPayload,
} from "@clipstack/shared";
import { downloadObjectToFile, uploadFileToS3 } from "@clipstack/shared/storage";
import { checkProjectCreditBalanceBeforeAnalysis } from "../credits.js";
import { ensureWorkerSchema, pool } from "../db.js";
import { runFfmpeg, runFfprobe } from "../ffmpeg.js";
import { mediaFastQueue, publishProjectEvent } from "../redis.js";

const MAX_DURATION_SEC = Number.parseInt(
  process.env.MAX_VIDEO_DURATION_SEC || "10800",
  10,
);

export async function processIngestJob(payload: IngestJobPayload): Promise<void> {
  const { projectId } = payload;
  const workDir = path.join(os.tmpdir(), "jobs", `ingest-${projectId}-${Date.now()}`);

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

    // Pre-analysis credit balance verification (fail fast before encoding)
    await checkProjectCreditBalanceBeforeAnalysis(projectId, probe.durationSec);

    const proxyKey = `proxies/${projectId}/proxy.mp4`;
    const audioKey = `audio/${projectId}/audio.mp3`;

    // Generate 480p H.264 browser proxy AND extract/upload 16 kHz mono MP3 in parallel
    await emitIngestProgress(20, "Preparing preview & audio track...");
    let lastProxyEmit = 20;
    const totalUs = Math.max(1, probe.durationSec * 1_000_000);

    const encodeProxy = () =>
      runFfmpeg({
        args: [
          "-y",
          "-i",
          sourcePath,
          "-vf",
          "scale=-2:'min(ih,480)'",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-crf",
          "27",
          "-g",
          "30",
          "-keyint_min",
          "30",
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
          const pct = Math.min(78, 20 + Math.round((outTimeUs / totalUs) * 58));
          if (pct >= lastProxyEmit + 4) {
            lastProxyEmit = pct;
            void emitIngestProgress(pct, "Preparing preview video...");
          }
        },
      });

    const extractAndUploadAudio = async () => {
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
      await uploadFileToS3(audioKey, audioPath, "audio/mpeg");
    };

    await Promise.all([encodeProxy(), extractAndUploadAudio()]);

    // Verify the preview video is complete before saving it (never ship a broken file)
    const proxyProbe = await runFfprobe(proxyPath);
    if (
      !proxyProbe.hasVideoStream ||
      Math.abs(proxyProbe.durationSec - probe.durationSec) > Math.max(3, probe.durationSec * 0.03)
    ) {
      throw new Error(
        "The preview video didn't finish building correctly. Please try again.",
      );
    }

    await emitIngestProgress(85, "Uploading preview video...");
    await uploadFileToS3(proxyKey, proxyPath, "video/mp4");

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

    await pool.query(
      `UPDATE projects
       SET proxy_r2_key = $1,
           audio_r2_key = $2,
           duration_sec = $3,
           fps = $4,
           width = $5,
           height = $6,
           face_track = '[]'::jsonb,
           edit_timeline = $7::jsonb,
           status = 'transcribing',
           error_message = NULL
       WHERE id = $8`,
      [
        proxyKey,
        audioKey,
        probe.durationSec,
        probe.fps,
        probe.width,
        probe.height,
        JSON.stringify(initialTimeline),
        projectId,
      ],
    );

    await publishProjectEvent({
      type: "project.status",
      projectId,
      status: "transcribing",
      percent: 5,
      stageLabel: "Starting speech transcription...",
      timestamp: new Date().toISOString(),
    });

    await mediaFastQueue.add("transcribe", { projectId });

    // Compute lightweight preview speaker tracking in the background so it never
    // blocks transcription or clip finding (exports compute their own tracking).
    if (probe.width / Math.max(1, probe.height) > 0.62) {
      await mediaFastQueue
        .add("track_faces", { projectId }, { attempts: 1 })
        .catch(() => {});
    }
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

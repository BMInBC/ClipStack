import { mkdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildProjectEditTimeline,
  type IngestJobPayload,
} from "@clipstack/shared";
import { COLLECTIONS, nowIso } from "@clipstack/shared/firestore";
import {
  downloadObjectToFile,
  editTimelineBlobKey,
  putJsonToS3,
  uploadFileToS3,
} from "@clipstack/shared/storage";
import {
  checkAndChargeProjectAnalysisCredits,
  refundProjectAnalysisCredits,
} from "../credits.js";
import { db } from "../db.js";
import { type ProbeMetadata, runFfmpeg, runFfprobe } from "../ffmpeg.js";
import {
  createProgressReporter,
  isActivePipelineRun,
  markProjectFailed,
  reportStageProgress,
} from "../progress.js";
import { addMediaFastJobSafe } from "../redis.js";
import { clearStageStart, recordStageStart, recordStageTiming } from "../stage-timings.js";

const MAX_DURATION_SEC = Number.parseInt(
  process.env.MAX_VIDEO_DURATION_SEC || "10800",
  10,
);
const PROXY_ENCODE_TIMEOUT_MS = Number.parseInt(
  process.env.INGEST_PROXY_TIMEOUT_MS || String(45 * 60 * 1000),
  10,
);
const AUDIO_EXTRACT_TIMEOUT_MS = Number.parseInt(
  process.env.INGEST_AUDIO_TIMEOUT_MS || String(15 * 60 * 1000),
  10,
);
const PROBE_TIMEOUT_MS = Number.parseInt(
  process.env.FFPROBE_TIMEOUT_MS || "60000",
  10,
);

const MAX_BROWSER_READY_PROXY_BYTES = 150 * 1024 * 1024; // 150 MiB

function isBrowserReadyMp4(probe: ProbeMetadata, sourceSizeBytes: number): boolean {
  return (
    probe.hasVideoStream &&
    probe.videoCodec === "h264" &&
    (!probe.audioCodec || probe.audioCodec === "aac") &&
    probe.formatName.toLowerCase().includes("mp4") &&
    probe.height <= 720 &&
    sourceSizeBytes > 0 &&
    sourceSizeBytes <= MAX_BROWSER_READY_PROXY_BYTES
  );
}

export async function processIngestJob(
  payload: IngestJobPayload,
  options?: { isRetry?: boolean; isFinalAttempt?: boolean; queueWaitMs?: number },
): Promise<void> {
  const { projectId, runId } = payload;
  const isFinalAttempt = options?.isFinalAttempt ?? true;
  const stageStartedAtMs = Date.now();
  let knownDurationSec: number | null = null;
  const workDir = path.join(os.tmpdir(), "jobs", `ingest-${projectId}-${Date.now()}`);
  const progress = createProgressReporter({
    projectId,
    status: "ingesting",
    runId,
    initialPercent: options?.isRetry ? 0 : 5,
    initialLabel: options?.isRetry ? "Retrying..." : "Downloading source video...",
  });

  try {
    if (!(await isActivePipelineRun(projectId, runId))) {
      console.log(
        `[worker:ingest] Skipping stale run ${runId} for project ${projectId}`,
      );
      return;
    }
    const projectSnap = await db.collection(COLLECTIONS.projects).doc(projectId).get();
    if (!projectSnap.exists) {
      throw new Error(`Project not found: ${projectId}`);
    }
    const project = projectSnap.data() as { source_r2_key: string };

    if (options?.isRetry) {
      await progress.emit(0, "Retrying...", { reset: true });
    }
    await recordStageStart(projectId, runId);
    await progress.emit(5, "Downloading source video...");
    progress.startHeartbeat();

    await mkdir(workDir, { recursive: true });
    const sourcePath = path.join(workDir, "source");
    const proxyPath = path.join(workDir, "proxy.mp4");
    const audioPath = path.join(workDir, "audio.mp3");

    let lastDownloadEmit = 5;
    let lastDownloadEmitAt = 0;
    await downloadObjectToFile(
      project.source_r2_key,
      sourcePath,
      (loaded, total) => {
        const pct = 5 + Math.round((loaded / Math.max(1, total)) * 11);
        const now = Date.now();
        if (pct >= lastDownloadEmit + 1 || now - lastDownloadEmitAt >= 2500) {
          lastDownloadEmit = Math.max(lastDownloadEmit, pct);
          lastDownloadEmitAt = now;
          const loadedMb = (loaded / (1024 * 1024)).toFixed(1);
          const totalMb = (total / (1024 * 1024)).toFixed(1);
          void progress.emit(
            pct,
            `Downloading source video (${loadedMb}/${totalMb} MB)...`,
          );
        }
      },
    );

    await progress.emit(17, "Probing video metadata...");
    const probe = await runFfprobe(sourcePath, PROBE_TIMEOUT_MS);
    knownDurationSec = probe.durationSec;
    if (probe.durationSec > MAX_DURATION_SEC) {
      throw new Error(
        `Video duration (${Math.round(probe.durationSec)}s) exceeds maximum allowed (${MAX_DURATION_SEC}s).`,
      );
    }

    // Atomically reserve credits as soon as server-side duration is known
    // (before proxy encoding or Whisper runs); refunded automatically on final failure.
    await checkAndChargeProjectAnalysisCredits(projectId, probe.durationSec);

    const proxyKey = `proxies/${projectId}/proxy.mp4`;
    const audioKey = `audio/${projectId}/audio.mp3`;
    const sourceSizeBytes = (await stat(sourcePath)).size;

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
        timeoutMs: AUDIO_EXTRACT_TIMEOUT_MS,
      });
      await uploadFileToS3(audioKey, audioPath, "audio/mpeg");
    };

    let finalProxyKey = proxyKey;

    if (isBrowserReadyMp4(probe, sourceSizeBytes)) {
      // Fast path: source is already a compact H.264/AAC MP4 (<=720p, <=150 MiB).
      // Reuse it directly for preview instead of re-encoding and re-uploading.
      finalProxyKey = project.source_r2_key;
      await progress.emit(30, "Extracting audio track...");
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
        timeoutMs: AUDIO_EXTRACT_TIMEOUT_MS,
      });
      await progress.emit(75, "Uploading audio track...");
      await uploadFileToS3(audioKey, audioPath, "audio/mpeg");
      await progress.emit(96, "Finalizing media prep...");
    } else {
      // Generate compact 480p H.264 browser proxy AND extract/upload 16 kHz mono MP3 in parallel
      await progress.emit(20, "Preparing preview & audio track...");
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
            "superfast",
            "-crf",
            "28",
            "-maxrate",
            "650k",
            "-bufsize",
            "1300k",
            "-g",
            "48",
            "-keyint_min",
            "48",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "64k",
            "-movflags",
            "+faststart",
            "-progress",
            "pipe:1",
            proxyPath,
          ],
          timeoutMs: PROXY_ENCODE_TIMEOUT_MS,
          onProgressUs: (outTimeUs) => {
            const pct = Math.min(78, 20 + Math.round((outTimeUs / totalUs) * 58));
            if (pct >= lastProxyEmit + 4) {
              lastProxyEmit = pct;
              void progress.emit(pct, "Preparing preview video...");
            }
          },
        });

      const settled = await Promise.allSettled([encodeProxy(), extractAndUploadAudio()]);
      const firstRejected = settled.find(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      if (firstRejected) {
        throw firstRejected.reason;
      }

      // Verify the preview video is complete before saving it (never ship a broken file)
      const proxyProbe = await runFfprobe(proxyPath, PROBE_TIMEOUT_MS);
      if (
        !proxyProbe.hasVideoStream ||
        Math.abs(proxyProbe.durationSec - probe.durationSec) > Math.max(3, probe.durationSec * 0.03)
      ) {
        throw new Error(
          "The preview video didn't finish building correctly. Please try again.",
        );
      }

      const proxySizeBytes = (await stat(proxyPath)).size;
      const sourceIsPlayableMp4 =
        probe.videoCodec === "h264" &&
        (!probe.audioCodec || probe.audioCodec === "aac") &&
        probe.formatName.toLowerCase().includes("mp4");

      if (sourceIsPlayableMp4 && proxySizeBytes >= sourceSizeBytes) {
        // Never upload a proxy that ended up larger than the browser-ready source.
        finalProxyKey = project.source_r2_key;
        await progress.emit(96, "Finalizing media prep...");
      } else {
        await progress.emit(82, "Uploading preview video...");
        let lastUploadEmit = 82;
        await uploadFileToS3(proxyKey, proxyPath, "video/mp4", (loaded, total) => {
          const pct = Math.min(99, 82 + Math.round((loaded / Math.max(1, total)) * 17));
          if (pct >= lastUploadEmit + 1) {
            lastUploadEmit = pct;
            const loadedMb = (loaded / (1024 * 1024)).toFixed(1);
            const totalMb = (total / (1024 * 1024)).toFixed(1);
            void progress.emit(
              pct,
              `Uploading preview video (${loadedMb}/${totalMb} MB)...`,
            );
          }
        });
      }
    }

    const initialTimeline = buildProjectEditTimeline({
      source: {
        original: project.source_r2_key,
        proxy: finalProxyKey,
        fps: probe.fps,
        durationSec: probe.durationSec,
        width: probe.width,
        height: probe.height,
      },
      clips: [],
    });

    const timelineKey = editTimelineBlobKey(projectId);
    await putJsonToS3(timelineKey, initialTimeline);

    const updated = await db.runTransaction(async (tx) => {
      const ref = db.collection(COLLECTIONS.projects).doc(projectId);
      const snap = await tx.get(ref);
      if (!snap.exists) return false;
      const current = snap.data()?.pipeline_run_id;
      if (runId && current !== null && current !== undefined && current !== runId) {
        return false;
      }
      tx.update(ref, {
        proxy_r2_key: finalProxyKey,
        audio_r2_key: audioKey,
        duration_sec: probe.durationSec,
        fps: probe.fps,
        width: probe.width,
        height: probe.height,
        face_track_r2_key: null,
        edit_timeline_r2_key: timelineKey,
        status: "transcribing",
        progress_percent: 5,
        progress_label: "Starting speech transcription...",
        error_message: null,
        updated_at: nowIso(),
      });
      return true;
    });

    progress.stop();
    if (runId && !updated) {
      console.log(
        `[worker:ingest] Run ${runId} superseded before handoff for project ${projectId}; skipping transcribe enqueue`,
      );
      return;
    }

    await recordStageTiming({
      projectId,
      runId,
      stage: "ingesting",
      videoDurationSec: probe.durationSec,
      queueWaitMs: options?.queueWaitMs,
      durationMs: Date.now() - stageStartedAtMs,
      outcome: "completed",
    });
    await clearStageStart(projectId, runId);

    await reportStageProgress(
      projectId,
      "transcribing",
      5,
      "Starting speech transcription...",
      { runId },
    );

    await addMediaFastJobSafe(
      "transcribe",
      { projectId, ...(runId ? { runId } : {}) },
      runId ? { jobId: `transcribe-${projectId}-${runId}` } : undefined,
    );

    // Compute lightweight preview speaker tracking in the background so it never
    // blocks transcription or clip finding (exports compute their own tracking).
    if (probe.width / Math.max(1, probe.height) > 0.62) {
      await addMediaFastJobSafe("track_faces", { projectId }, { attempts: 1 }).catch(
        () => {},
      );
    }
  } catch (err) {
    progress.stop();
    await recordStageTiming({
      projectId,
      runId,
      stage: "ingesting",
      videoDurationSec: knownDurationSec,
      queueWaitMs: options?.queueWaitMs,
      durationMs: Date.now() - stageStartedAtMs,
      outcome: "failed",
    });
    if (isFinalAttempt) {
      await clearStageStart(projectId, runId);
      const message = err instanceof Error ? err.message : String(err);
      await markProjectFailed(projectId, message, { runId });
      await refundProjectAnalysisCredits(projectId).catch((refundErr) => {
        console.error(
          `[worker:ingest] Failed to refund credits for project ${projectId}:`,
          refundErr instanceof Error ? refundErr.message : String(refundErr),
        );
      });
    }
    throw err;
  } finally {
    progress.stop();
    await rm(workDir, { recursive: true, force: true });
  }
}

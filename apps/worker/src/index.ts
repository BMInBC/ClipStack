import "./env.js";
import { UnrecoverableError, Worker } from "bullmq";
import {
  type AnalyzeJobPayload,
  type CleanupExpiredMediaJobPayload,
  type ComputeSplitScreenJobPayload,
  formatUserFriendlyError,
  type IngestJobPayload,
  isLegacyYoutubeImportEnabled,
  type LinkImportJobPayload,
  QUEUE_MEDIA_FAST,
  QUEUE_MEDIA_RENDER,
  type RemixJobPayload,
  type RenderJobPayload,
  type TrackFacesJobPayload,
  type TranscribeJobPayload,
  type YoutubeImportJobPayload,
} from "@clipstack/shared";
import { COLLECTIONS, withFirestoreRetry } from "@clipstack/shared/firestore";
import { db } from "./db.js";
import { processAnalyzeJob } from "./processors/analyze.js";
import {
  ensureRetentionSchema,
  processCleanupExpiredMediaJob,
} from "./processors/cleanup-media.js";
import { processIngestJob } from "./processors/ingest.js";
import { processLinkImportJob } from "./processors/link-import.js";
import { processRemixJob } from "./processors/remix.js";
import { processRenderJob } from "./processors/render.js";
import { processComputeSplitScreenJob } from "./processors/split-screen.js";
import { processTrackFacesJob } from "./processors/track-faces.js";
import { processTranscribeJob } from "./processors/transcribe.js";
import { processYoutubeImportJob } from "./processors/youtube.js";
import {
  createBullConnection,
  mediaFastQueue,
  mediaRenderQueue,
  pubRedis,
  publishProjectEvent,
} from "./redis.js";
import { refundProjectAnalysisCredits } from "./credits.js";
import { isActivePipelineRun, markProjectFailed } from "./progress.js";
import { startProjectWatchdog } from "./watchdog.js";

const FAST_CONCURRENCY = Math.max(
  1,
  Number.parseInt(process.env.MEDIA_FAST_CONCURRENCY || "2", 10) || 2,
);

const fastWorker = new Worker(
  QUEUE_MEDIA_FAST,
  async (job) => {
    const maxAttempts = job.opts?.attempts ?? 1;
    const isFinalAttempt = job.attemptsMade + 1 >= maxAttempts;
    const isRetry = job.attemptsMade > 0;
    const queueWaitMs =
      typeof job.processedOn === "number" && typeof job.timestamp === "number"
        ? Math.max(0, job.processedOn - job.timestamp)
        : 0;
    switch (job.name) {
      case "ingest":
        await processIngestJob(job.data as IngestJobPayload, {
          isFinalAttempt,
          isRetry,
          queueWaitMs,
        });
        break;
      case "track_faces":
        await processTrackFacesJob(job.data as TrackFacesJobPayload);
        break;
      case "compute_split_screen":
        await processComputeSplitScreenJob(
          job.data as ComputeSplitScreenJobPayload,
        );
        break;
      case "transcribe":
        await processTranscribeJob(job.data as TranscribeJobPayload, {
          isFinalAttempt,
          isRetry,
          queueWaitMs,
        });
        break;
      case "analyze": {
        await processAnalyzeJob(job.data as AnalyzeJobPayload, {
          isFinalAttempt,
          isRetry,
          queueWaitMs,
        });
        break;
      }
      case "remix":
        await processRemixJob(job.data as RemixJobPayload);
        break;
      case "link_import":
        await processLinkImportJob(job.data as LinkImportJobPayload);
        break;
      case "youtube_import":
        if (!isLegacyYoutubeImportEnabled()) {
          throw new Error("Legacy YouTube import is disabled by feature flag.");
        }
        await processYoutubeImportJob(job.data as YoutubeImportJobPayload);
        break;
      case "cleanup_expired_media":
        await processCleanupExpiredMediaJob(
          job.data as CleanupExpiredMediaJobPayload,
        );
        break;
      default:
        throw new Error(`Unknown media-fast job: ${job.name}`);
    }
  },
  {
    connection: createBullConnection(),
    concurrency: FAST_CONCURRENCY,
    lockDuration: 10 * 60 * 1000,
    stalledInterval: 60_000,
    maxStalledCount: 2,
  },
);

const renderWorker = new Worker(
  QUEUE_MEDIA_RENDER,
  async (job) => {
    if (job.name !== "render") {
      throw new UnrecoverableError(`Unknown media-render job: ${job.name}`);
    }
    const maxAttempts = job.opts?.attempts ?? 1;
    const isFinalAttempt = job.attemptsMade + 1 >= maxAttempts;
    await processRenderJob(job.data as RenderJobPayload, {
      isFinalAttempt,
      attemptNumber: job.attemptsMade + 1,
      maxAttempts,
    });
  },
  {
    connection: createBullConnection(),
    concurrency: 1,
    lockDuration: 10 * 60 * 1000,
    stalledInterval: 60_000,
    maxStalledCount: 2,
  },
);

async function reconcileFailedJob(
  jobName: string | undefined,
  jobData: unknown,
  err: Error,
  attemptsMade?: number,
  maxAttempts?: number,
): Promise<void> {
  const effectiveMax = maxAttempts ?? 1;
  const effectiveMade = attemptsMade ?? effectiveMax;
  if (effectiveMade < effectiveMax) {
    // Automatic retry pending — do not mark failed or refund yet.
    return;
  }
  const expectedStatus =
    jobName === "ingest"
      ? "ingesting"
      : jobName === "transcribe"
        ? "transcribing"
        : jobName === "analyze"
          ? "analyzing"
          : null;
  if (!expectedStatus || !jobData || typeof jobData !== "object") return;
  const projectId = (jobData as { projectId?: unknown }).projectId;
  const runId =
    typeof (jobData as { runId?: unknown }).runId === "string"
      ? (jobData as { runId: string }).runId
      : undefined;
  if (typeof projectId !== "string") return;
  try {
    if (!(await isActivePipelineRun(projectId, runId))) {
      return;
    }
    const snap = await db.collection(COLLECTIONS.projects).doc(projectId).get();
    if (snap.data()?.status === expectedStatus) {
      await markProjectFailed(projectId, err.message, { runId });
    }
    if (jobName === "ingest" || jobName === "transcribe" || jobName === "analyze") {
      await refundProjectAnalysisCredits(projectId);
    }
  } catch (reconcileErr) {
    console.warn(
      `[worker] failed to reconcile project ${projectId} after job failure:`,
      reconcileErr instanceof Error ? reconcileErr.message : String(reconcileErr),
    );
  }
}

fastWorker.on("completed", (job) => {
  console.log(`[media-fast] completed ${job.name} (${job.id})`);
});
fastWorker.on("error", (err) => {
  console.error("[media-fast] worker error:", err.message);
});
fastWorker.on("failed", (job, err) => {
  console.error(`[media-fast] failed ${job?.name} (${job?.id}):`, err.message);
  void reconcileFailedJob(
    job?.name,
    job?.data,
    err,
    job?.attemptsMade,
    job?.opts?.attempts,
  );
});

renderWorker.on("completed", (job) => {
  console.log(`[media-render] completed ${job.name} (${job.id})`);
});
renderWorker.on("error", (err) => {
  console.error("[media-render] worker error:", err.message);
});
renderWorker.on("failed", (job, err) => {
  const maxAttempts = job?.opts?.attempts ?? 1;
  const attemptsMade = job?.attemptsMade ?? maxAttempts;
  const isUnrecoverable = err instanceof UnrecoverableError;
  console.error(
    `[media-render] failed ${job?.name} (${job?.id}) attempt=${attemptsMade}/${maxAttempts}:`,
    err.stack || err.message,
  );
  if (!isUnrecoverable && attemptsMade < maxAttempts) {
    // Automatic retry pending — do not mark clip failed yet.
    return;
  }
  const data = job?.data as
    | { projectId?: unknown; clipId?: unknown }
    | undefined;
  const projectId = data?.projectId;
  const clipId = data?.clipId;
  if (typeof projectId !== "string" || typeof clipId !== "string") return;
  const userFacingError = formatUserFriendlyError(err.message, {
    context: "export",
  }).slice(0, 500);
  void (async () => {
    try {
      const clipRef = db.collection(COLLECTIONS.clips).doc(clipId);
      const updated = await withFirestoreRetry(
        () =>
          db.runTransaction(async (tx) => {
            const snap = await tx.get(clipRef);
            if (!snap.exists) return false;
            const st = snap.data()?.status;
            if (st !== "queued" && st !== "rendering") return false;
            tx.update(clipRef, {
              status: "failed",
              error_message: userFacingError,
            });
            return true;
          }),
        { label: `media-render:reconcile:${clipId}` },
      );
      if (updated) {
        await publishProjectEvent({
          type: "clip.progress",
          projectId,
          clipId,
          status: "failed",
          percent: 0,
          errorMessage: userFacingError,
          timestamp: new Date().toISOString(),
        }).catch(() => {});
      }
    } catch (reconcileErr) {
      console.warn(
        `[media-render] failed to reconcile clip ${clipId}:`,
        reconcileErr instanceof Error ? reconcileErr.message : String(reconcileErr),
      );
    }
  })();
});

process.on("unhandledRejection", (reason) => {
  console.error(
    "[clipstack-worker] unhandled rejection:",
    reason instanceof Error ? reason.message : reason,
  );
});

console.log(
  `[clipstack-worker] listening on queues: ${QUEUE_MEDIA_FAST} (concurrency=${FAST_CONCURRENCY}), ${QUEUE_MEDIA_RENDER} (concurrency=1)`,
);

startProjectWatchdog();

const MEDIA_CLEANUP_CRON = process.env.MEDIA_CLEANUP_CRON || "0 3 * * *";

async function bootstrapRetentionScheduler(): Promise<void> {
  try {
    await ensureRetentionSchema();
    await mediaFastQueue.upsertJobScheduler(
      "cleanup-expired-media-daily",
      { pattern: MEDIA_CLEANUP_CRON },
      {
        name: "cleanup_expired_media",
        data: {},
      },
    );
    await mediaFastQueue.add(
      "cleanup_expired_media",
      {},
      { jobId: `cleanup-startup-${Date.now()}` },
    );
    console.log(
      `[clipstack-worker] scheduled free-tier auto-cleanup (${MEDIA_CLEANUP_CRON}) & queued startup sweep`,
    );
  } catch (err) {
    console.error(
      "[clipstack-worker] failed to initialize media retention scheduler:",
      err instanceof Error ? err.message : err,
    );
  }
}

void bootstrapRetentionScheduler();

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[clipstack-worker] received ${signal}, draining workers...`);
  await Promise.all([fastWorker.close(), renderWorker.close()]);
  await Promise.all([
    mediaFastQueue.close(),
    mediaRenderQueue.close(),
    pubRedis.quit(),
  ]);
  console.log("[clipstack-worker] graceful shutdown complete");
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

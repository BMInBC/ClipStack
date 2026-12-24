import "./env.js";
import { Worker } from "bullmq";
import {
  type AnalyzeJobPayload,
  type CleanupExpiredMediaJobPayload,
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
import { pool } from "./db.js";
import { processAnalyzeJob } from "./processors/analyze.js";
import {
  ensureRetentionSchema,
  processCleanupExpiredMediaJob,
} from "./processors/cleanup-media.js";
import { processIngestJob } from "./processors/ingest.js";
import { processLinkImportJob } from "./processors/link-import.js";
import { processRemixJob } from "./processors/remix.js";
import { processRenderJob } from "./processors/render.js";
import { processTrackFacesJob } from "./processors/track-faces.js";
import { processTranscribeJob } from "./processors/transcribe.js";
import { processYoutubeImportJob } from "./processors/youtube.js";
import {
  createBullConnection,
  mediaFastQueue,
  mediaRenderQueue,
  pubRedis,
} from "./redis.js";

const fastWorker = new Worker(
  QUEUE_MEDIA_FAST,
  async (job) => {
    switch (job.name) {
      case "ingest":
        await processIngestJob(job.data as IngestJobPayload);
        break;
      case "track_faces":
        await processTrackFacesJob(job.data as TrackFacesJobPayload);
        break;
      case "transcribe":
        await processTranscribeJob(job.data as TranscribeJobPayload);
        break;
      case "analyze":
        await processAnalyzeJob(job.data as AnalyzeJobPayload);
        break;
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
    concurrency: 4,
    lockDuration: 5 * 60 * 1000,
    stalledInterval: 60_000,
    maxStalledCount: 2,
  },
);

const renderWorker = new Worker(
  QUEUE_MEDIA_RENDER,
  async (job) => {
    if (job.name !== "render") {
      throw new Error(`Unknown media-render job: ${job.name}`);
    }
    await processRenderJob(job.data as RenderJobPayload);
  },
  {
    connection: createBullConnection(),
    concurrency: 1,
    lockDuration: 5 * 60 * 1000,
    stalledInterval: 60_000,
    maxStalledCount: 2,
  },
);

fastWorker.on("completed", (job) => {
  console.log(`[media-fast] completed ${job.name} (${job.id})`);
});
fastWorker.on("failed", (job, err) => {
  console.error(`[media-fast] failed ${job?.name} (${job?.id}):`, err.message);
});

renderWorker.on("completed", (job) => {
  console.log(`[media-render] completed ${job.name} (${job.id})`);
});
renderWorker.on("failed", (job, err) => {
  console.error(`[media-render] failed ${job?.name} (${job?.id}):`, err.message);
});

console.log(
  `[clipstack-worker] listening on queues: ${QUEUE_MEDIA_FAST} (concurrency=4), ${QUEUE_MEDIA_RENDER} (concurrency=1)`,
);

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
    pool.end(),
  ]);
  console.log("[clipstack-worker] graceful shutdown complete");
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

import { Queue } from "bullmq";
import { Redis } from "ioredis";
import {
  QUEUE_MEDIA_FAST,
  QUEUE_MEDIA_RENDER,
  renderCancelRedisKey,
} from "@clipstack/shared";

function getRedisUrl(): string {
  return process.env.REDIS_URL || "redis://localhost:6379";
}

export function createRedisClient(label = "web:redis"): Redis {
  const client = new Redis(getRedisUrl(), {
    maxRetriesPerRequest: null,
    connectTimeout: 10_000,
    retryStrategy: (times) => Math.min(10_000, 500 * 2 ** Math.min(times - 1, 4)),
  });
  client.on("error", (err) => {
    console.error(`[${label}] connection error:`, err.message);
  });
  return client;
}

function isTransientRedisError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const msg = err instanceof Error ? err.message : String(err);
  return /etimedout|econnreset|econnrefused|eai_again|enotfound|epipe|timed out|connection is closed|stream isn't writeable|enableofflinequeue|loading|tryagain|busy/i.test(
    msg,
  );
}

async function withRedisRetry<T>(
  operation: () => Promise<T>,
  label: string,
  maxAttempts = 3,
  baseDelayMs = 600,
): Promise<T> {
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return await operation();
    } catch (err) {
      if (attempt >= maxAttempts || !isTransientRedisError(err)) {
        throw err;
      }
      const expDelay = Math.min(5_000, baseDelayMs * 2 ** (attempt - 1));
      const jitter = Math.floor(Math.random() * 200);
      const delay = expDelay + jitter;
      console.warn(
        `[web:redis] Transient Redis error during ${label} (${err instanceof Error ? err.message : String(err)}); retrying attempt ${attempt + 1}/${maxAttempts} in ${delay}ms...`,
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

const globalForQueues = globalThis as unknown as {
  sharedQueueRedis?: Redis;
  mediaFastQueue?: Queue;
  mediaRenderQueue?: Queue;
};

/**
 * BullMQ Queue producers only issue non-blocking commands and can safely share
 * a single Redis connection across queues instead of opening one per queue.
 */
export function getSharedQueueRedisConnection(): Redis {
  if (!globalForQueues.sharedQueueRedis) {
    globalForQueues.sharedQueueRedis = createRedisClient("web:redis:queue");
  }
  return globalForQueues.sharedQueueRedis;
}

export function getMediaFastQueue(): Queue {
  if (!globalForQueues.mediaFastQueue) {
    globalForQueues.mediaFastQueue = new Queue(QUEUE_MEDIA_FAST, {
      connection: getSharedQueueRedisConnection(),
      defaultJobOptions: {
        attempts: 2,
        backoff: { type: "exponential", delay: 3000 },
        removeOnComplete: 100,
        removeOnFail: 200,
      },
    });
  }
  return globalForQueues.mediaFastQueue;
}

export function getMediaRenderQueue(): Queue {
  if (!globalForQueues.mediaRenderQueue) {
    globalForQueues.mediaRenderQueue = new Queue(QUEUE_MEDIA_RENDER, {
      connection: getSharedQueueRedisConnection(),
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: "exponential", delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: 200,
      },
    });
  }
  return globalForQueues.mediaRenderQueue;
}

export function withQueueTimeout<T>(
  promise: Promise<T>,
  label = "Queue operation",
  timeoutMs = 8000,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `${label} timed out — the processing queue is unavailable. Please try again.`,
            ),
          ),
        timeoutMs,
      );
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function addMediaFastJob(
  name: string,
  data: Record<string, unknown>,
  opts?: { jobId?: string; attempts?: number },
) {
  const queue = getMediaFastQueue();
  return withRedisRetry(
    () => withQueueTimeout(queue.add(name, data, opts), `Queueing ${name}`),
    `Queueing ${name}`,
  );
}

export async function addMediaRenderJob(
  name: string,
  data: Record<string, unknown>,
  opts?: { jobId?: string },
) {
  const queue = getMediaRenderQueue();
  return withRedisRetry(
    () => withQueueTimeout(queue.add(name, data, opts), `Queueing ${name}`),
    `Queueing ${name}`,
  );
}

export interface ClipRenderQueueState {
  state: "active" | "waiting" | "delayed" | "none";
  jobId?: string;
}

/**
 * Inspects live (active, waiting, delayed) render jobs for a clip so repeated
 * Export clicks or "stuck" warnings never enqueue a duplicate render.
 * Ignores completed and failed jobs so retrying a finished/failed export works.
 */
export async function getClipRenderQueueState(
  clipId: string,
): Promise<ClipRenderQueueState> {
  const queue = getMediaRenderQueue();
  const [activeJobs, waitingJobs, delayedJobs] = await withQueueTimeout(
    Promise.all([
      queue.getJobs(["active"], 0, 100),
      queue.getJobs(["waiting", "prioritized"], 0, 200),
      queue.getJobs(["delayed"], 0, 200),
    ]),
    "Inspecting render queue state",
  );

  const matchClip = (job: { name?: string; data?: unknown }) => {
    if (job.name !== "render") return false;
    const data = job.data as { clipId?: unknown } | undefined;
    return data?.clipId === clipId;
  };

  const active = activeJobs.find(matchClip);
  if (active) return { state: "active", jobId: active.id };
  const waiting = waitingJobs.find(matchClip);
  if (waiting) return { state: "waiting", jobId: waiting.id };
  const delayed = delayedJobs.find(matchClip);
  if (delayed) return { state: "delayed", jobId: delayed.id };
  return { state: "none" };
}

export async function clearClipRenderCancellation(clipId: string): Promise<void> {
  try {
    const conn = getSharedQueueRedisConnection();
    await withQueueTimeout(
      conn.del(renderCancelRedisKey(clipId)),
      "Clearing render cancel flag",
      3000,
    );
  } catch {
    // Best effort — individual exportEventId keys are unique per render
  }
}

/**
 * Signals cancellation for a clip render in Redis (for active workers) and
 * removes any waiting/delayed BullMQ jobs for this clip from the render queue.
 */
export async function cancelClipRenderInQueue(
  clipId: string,
  exportEventId?: string | null,
): Promise<{ removedQueuedJobs: number; hadActiveJob: boolean }> {
  const conn = getSharedQueueRedisConnection();
  const ttlSec = 900; // 15 minutes
  try {
    const ops: Array<Promise<unknown>> = [
      conn.set(renderCancelRedisKey(clipId), "1", "EX", ttlSec),
    ];
    if (exportEventId) {
      ops.push(
        conn.set(
          renderCancelRedisKey(clipId, exportEventId),
          "1",
          "EX",
          ttlSec,
        ),
      );
    }
    await withQueueTimeout(Promise.all(ops), "Setting render cancel flag", 5000);
  } catch (err) {
    console.warn(
      `[redis] Could not set render cancel flag for clip ${clipId}:`,
      err instanceof Error ? err.message : String(err),
    );
  }

  let removedQueuedJobs = 0;
  let hadActiveJob = false;
  try {
    const queue = getMediaRenderQueue();
    const [activeJobs, waitingJobs, delayedJobs] = await withQueueTimeout(
      Promise.all([
        queue.getJobs(["active"], 0, 100),
        queue.getJobs(["waiting", "prioritized"], 0, 200),
        queue.getJobs(["delayed"], 0, 200),
      ]),
      "Inspecting render queue for cancellation",
      5000,
    );

    const matchClip = (job: { name?: string; data?: unknown }) => {
      if (job.name !== "render") return false;
      const data = job.data as { clipId?: unknown } | undefined;
      return data?.clipId === clipId;
    };

    if (activeJobs.some(matchClip)) {
      hadActiveJob = true;
    }

    const queuedMatches = [...waitingJobs, ...delayedJobs].filter(matchClip);
    for (const job of queuedMatches) {
      try {
        await job.remove();
        removedQueuedJobs += 1;
      } catch {
        // Job may have transitioned to active right as we removed it; cancel flag handles it
        hadActiveJob = true;
      }
    }
  } catch (err) {
    console.warn(
      `[redis] Could not remove queued render jobs for clip ${clipId}:`,
      err instanceof Error ? err.message : String(err),
    );
  }

  return { removedQueuedJobs, hadActiveJob };
}

export const PIPELINE_JOB_NAMES = ["ingest", "transcribe", "analyze"] as const;
export type PipelineJobName = (typeof PIPELINE_JOB_NAMES)[number];

export interface ProjectPipelineQueueState {
  state: "active" | "waiting" | "delayed" | "none";
  jobId?: string;
  jobName?: string;
  jobsAhead?: number;
  activeCount?: number;
}

/**
 * Inspects live (non-completed, non-failed) pipeline jobs for a project.
 * Never counts completed or failed jobs, so a real restart after completion
 * or failure is never blocked.
 */
export async function getProjectPipelineQueueState(
  projectId: string,
): Promise<ProjectPipelineQueueState> {
  const queue = getMediaFastQueue();
  const allowed = new Set<string>(PIPELINE_JOB_NAMES);
  const [activeJobs, waitingJobs, delayedJobs] = await withQueueTimeout(
    Promise.all([
      queue.getJobs(["active"], 0, 200),
      queue.getJobs(["waiting", "prioritized"], 0, 500),
      queue.getJobs(["delayed"], 0, 500),
    ]),
    "Inspecting queue state",
  );

  const matchProject = (job: { name?: string; data?: unknown }) => {
    if (!job.name || !allowed.has(job.name)) return false;
    const data = job.data as { projectId?: unknown } | undefined;
    return data?.projectId === projectId;
  };

  const activePipelineCount = activeJobs.filter((j) =>
    Boolean(j.name && allowed.has(j.name)),
  ).length;
  const active = activeJobs.find(matchProject);
  if (active) {
    return {
      state: "active",
      jobId: active.id,
      jobName: active.name,
      jobsAhead: 0,
      activeCount: activePipelineCount,
    };
  }
  const waitingIdx = waitingJobs.findIndex(matchProject);
  if (waitingIdx >= 0) {
    const waiting = waitingJobs[waitingIdx]!;
    return {
      state: "waiting",
      jobId: waiting.id,
      jobName: waiting.name,
      jobsAhead: waitingIdx + activePipelineCount,
      activeCount: activePipelineCount,
    };
  }
  const delayed = delayedJobs.find(matchProject);
  if (delayed) {
    return {
      state: "delayed",
      jobId: delayed.id,
      jobName: delayed.name,
      jobsAhead: waitingJobs.length + activePipelineCount,
      activeCount: activePipelineCount,
    };
  }
  return { state: "none", jobsAhead: 0, activeCount: activePipelineCount };
}

/**
 * Removes stale queued/active jobs for a project before re-enqueuing a stage
 * so old retries cannot race with a fresh restart.
 */
export async function removeProjectQueueJobs(
  projectId: string,
  jobNames: string[],
): Promise<number> {
  const queue = getMediaFastQueue();
  const allowed = new Set(jobNames);
  let removed = 0;
  const jobs = await withQueueTimeout(
    queue.getJobs(["active", "waiting", "delayed", "prioritized"], 0, 500),
    "Inspecting queue",
  );
  for (const job of jobs) {
    if (!allowed.has(job.name)) continue;
    const data = job.data as { projectId?: unknown } | undefined;
    if (data?.projectId !== projectId) continue;
    try {
      if (typeof job.discard === "function") {
        job.discard();
      }
      await withQueueTimeout(job.remove(), `Removing stale ${job.name} job`, 5000);
      removed += 1;
    } catch (err) {
      console.warn(
        `[queue] Could not remove stale ${job.name} job ${job.id} for ${projectId}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return removed;
}

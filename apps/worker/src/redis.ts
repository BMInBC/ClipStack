import { Redis } from "ioredis";
import { Queue } from "bullmq";
import {
  projectEventsChannel,
  QUEUE_MEDIA_FAST,
  QUEUE_MEDIA_RENDER,
  type ProjectSseEvent,
} from "@clipstack/shared";

export function getRedisUrl(): string {
  return process.env.REDIS_URL || "redis://localhost:6379";
}

export function createBullConnection(): Redis {
  const conn = new Redis(getRedisUrl(), {
    maxRetriesPerRequest: null,
    connectTimeout: 15_000,
    retryStrategy: (times) => Math.min(15_000, 500 * 2 ** Math.min(times - 1, 5)),
  });
  conn.on("error", (err) => {
    console.error("[worker:redis] connection error:", err.message);
  });
  return conn;
}

export const pubRedis = new Redis(getRedisUrl(), {
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
  connectTimeout: 10_000,
  keepAlive: 30_000,
  retryStrategy: (times) => Math.min(15_000, 500 * 2 ** Math.min(times - 1, 5)),
});
pubRedis.on("error", (err) => {
  console.error("[worker:redis] pub error:", err.message);
});

export function isTransientRedisError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const msg = err instanceof Error ? err.message : String(err);
  return /etimedout|econnreset|econnrefused|eai_again|enotfound|epipe|timed out|connection is closed|stream isn't writeable|enableofflinequeue|loading|tryagain|busy/i.test(
    msg,
  );
}

export async function withRedisRetry<T>(
  operation: () => Promise<T>,
  opts?: {
    label?: string;
    maxAttempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<T> {
  const maxAttempts = Math.max(1, opts?.maxAttempts ?? 4);
  const baseDelayMs = Math.max(50, opts?.baseDelayMs ?? 1000);
  const maxDelayMs = Math.max(baseDelayMs, opts?.maxDelayMs ?? 12_000);
  const label = opts?.label ?? "worker:redis";
  const sleep =
    opts?.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return await operation();
    } catch (err) {
      if (attempt >= maxAttempts || !isTransientRedisError(err)) {
        throw err;
      }
      const expDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const jitter = Math.floor(Math.random() * Math.min(400, expDelay * 0.25));
      const delay = expDelay + jitter;
      console.warn(
        `[${label}] Transient Redis error (${err instanceof Error ? err.message : String(err)}); retrying attempt ${attempt + 1}/${maxAttempts} in ${delay}ms...`,
      );
      await sleep(delay);
    }
  }
}

// BullMQ Queue producers only issue non-blocking commands and can safely share
// one Redis connection (Worker instances still get dedicated connections via createBullConnection).
const sharedQueueConnection = createBullConnection();

export const mediaFastQueue = new Queue(QUEUE_MEDIA_FAST, {
  connection: sharedQueueConnection,
  defaultJobOptions: {
    attempts: 2,
    backoff: { type: "exponential", delay: 3000 },
    removeOnComplete: 100,
    removeOnFail: 200,
  },
});

export const mediaRenderQueue = new Queue(QUEUE_MEDIA_RENDER, {
  connection: sharedQueueConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 5000 },
    removeOnComplete: 100,
    removeOnFail: 200,
  },
});

export async function publishProjectEvent(event: ProjectSseEvent): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      pubRedis.publish(
        projectEventsChannel(event.projectId),
        JSON.stringify(event),
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Redis publish timed out after 5s")),
          5000,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Best-effort SSE publish that never throws, so a transient Redis pub/sub
 * latency spike or disconnect can never abort a render or pipeline job.
 */
export async function publishProjectEventBestEffort(
  event: ProjectSseEvent,
  publishFn: (evt: ProjectSseEvent) => Promise<void> = publishProjectEvent,
): Promise<boolean> {
  try {
    await publishFn(event);
    return true;
  } catch (err) {
    console.warn(
      `[worker:redis] Best-effort publish failed for ${event.type} (${event.projectId}):`,
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

/**
 * Enqueue a downstream pipeline job with a timeout and retry so a brief Redis
 * hiccup never leaves a project stranded between stages.
 */
export async function addMediaFastJobSafe(
  name: string,
  data: Record<string, unknown>,
  opts?: { jobId?: string; attempts?: number },
): Promise<void> {
  await withRedisRetry(
    async () => {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          mediaFastQueue.add(name, data, opts),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Queueing ${name} timed out after 15s`)),
              15_000,
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    { label: `worker:queue:${name}`, maxAttempts: 4, baseDelayMs: 1000 },
  );
}

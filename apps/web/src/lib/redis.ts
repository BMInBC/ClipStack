import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { QUEUE_MEDIA_FAST, QUEUE_MEDIA_RENDER } from "@clipstack/shared";

function getRedisUrl(): string {
  return process.env.REDIS_URL || "redis://localhost:6379";
}

export function createRedisClient(): Redis {
  return new Redis(getRedisUrl(), {
    maxRetriesPerRequest: null,
  });
}

const globalForQueues = globalThis as unknown as {
  mediaFastQueue?: Queue;
  mediaRenderQueue?: Queue;
};

export function getMediaFastQueue(): Queue {
  if (!globalForQueues.mediaFastQueue) {
    globalForQueues.mediaFastQueue = new Queue(QUEUE_MEDIA_FAST, {
      connection: createRedisClient(),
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
      connection: createRedisClient(),
      defaultJobOptions: {
        attempts: 1,
        removeOnComplete: 100,
        removeOnFail: 200,
      },
    });
  }
  return globalForQueues.mediaRenderQueue;
}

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
  return new Redis(getRedisUrl(), {
    maxRetriesPerRequest: null,
  });
}

export const pubRedis = new Redis(getRedisUrl(), {
  maxRetriesPerRequest: null,
});

export const mediaFastQueue = new Queue(QUEUE_MEDIA_FAST, {
  connection: createBullConnection(),
  defaultJobOptions: {
    attempts: 2,
    backoff: { type: "exponential", delay: 3000 },
    removeOnComplete: 100,
    removeOnFail: 200,
  },
});

export const mediaRenderQueue = new Queue(QUEUE_MEDIA_RENDER, {
  connection: createBullConnection(),
  defaultJobOptions: {
    attempts: 1,
    removeOnComplete: 100,
    removeOnFail: 200,
  },
});

export async function publishProjectEvent(event: ProjectSseEvent): Promise<void> {
  await pubRedis.publish(
    projectEventsChannel(event.projectId),
    JSON.stringify(event),
  );
}

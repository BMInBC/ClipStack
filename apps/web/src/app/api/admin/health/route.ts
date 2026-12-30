import { NextResponse } from "next/server";
import { QUEUE_MEDIA_FAST, QUEUE_MEDIA_RENDER } from "@clipstack/shared";
import { requireAdminUser } from "@/lib/auth";
import {
  getMediaFastQueue,
  getMediaRenderQueue,
  getSharedQueueRedisConnection,
  withQueueTimeout,
} from "@/lib/redis";

interface QueueHealthSnapshot {
  name: string;
  waiting: number;
  active: number;
  delayed: number;
  failed: number;
  completed: number;
  paused: boolean;
  workerCount: number;
}

interface FailedJobSummary {
  queue: string;
  id: string;
  name: string;
  projectId: string | null;
  clipId: string | null;
  failedReason: string;
  attemptsMade: number;
  timestamp: string | null;
  finishedOn: string | null;
}

function sanitizeErrorText(raw: string | undefined | null): string {
  if (!raw) return "Unknown error";
  return raw
    .replace(/(redis|rediss|postgres|postgresql|https?):\/\/\S+/gi, "[redacted-url]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 280);
}

async function readQueueSnapshot(
  name: string,
  queue: ReturnType<typeof getMediaFastQueue>,
): Promise<{
  snapshot: QueueHealthSnapshot;
  failedJobs: FailedJobSummary[];
}> {
  const [counts, paused, workers, failed] = await withQueueTimeout(
    Promise.all([
      queue.getJobCounts("waiting", "active", "delayed", "failed", "completed"),
      queue.isPaused().catch(() => false),
      typeof queue.getWorkers === "function"
        ? queue.getWorkers().catch(() => [])
        : Promise.resolve([]),
      queue.getFailed(0, 14).catch(() => []),
    ]),
    `Reading ${name} health`,
    6000,
  );

  const failedJobs: FailedJobSummary[] = failed.map((job) => {
    const data = (job.data ?? {}) as Record<string, unknown>;
    return {
      queue: name,
      id: String(job.id ?? ""),
      name: String(job.name ?? "job"),
      projectId: typeof data.projectId === "string" ? data.projectId : null,
      clipId: typeof data.clipId === "string" ? data.clipId : null,
      failedReason: sanitizeErrorText(job.failedReason),
      attemptsMade: Number(job.attemptsMade ?? 0) || 0,
      timestamp:
        typeof job.timestamp === "number"
          ? new Date(job.timestamp).toISOString()
          : null,
      finishedOn:
        typeof job.finishedOn === "number"
          ? new Date(job.finishedOn).toISOString()
          : null,
    };
  });

  return {
    snapshot: {
      name,
      waiting: counts.waiting ?? 0,
      active: counts.active ?? 0,
      delayed: counts.delayed ?? 0,
      failed: counts.failed ?? 0,
      completed: counts.completed ?? 0,
      paused: Boolean(paused),
      workerCount: Array.isArray(workers) ? workers.length : 0,
    },
    failedJobs,
  };
}

export async function GET(request: Request) {
  try {
    const auth = await requireAdminUser(request);
    if (auth.response) return auth.response;

    const checkedAt = new Date().toISOString();
    let redisOk = false;
    let redisLatencyMs: number | null = null;
    let redisError: string | null = null;

    try {
      const start = Date.now();
      await withQueueTimeout(
        getSharedQueueRedisConnection().ping(),
        "Redis ping",
        4000,
      );
      redisLatencyMs = Date.now() - start;
      redisOk = true;
    } catch (err) {
      redisError = sanitizeErrorText(
        err instanceof Error ? err.message : String(err),
      );
    }

    if (!redisOk) {
      return NextResponse.json({
        status: "offline",
        checkedAt,
        redis: { ok: false, latencyMs: null, error: redisError },
        queues: [],
        totalWorkers: 0,
        failedJobs: [],
      });
    }

    const [fastRes, renderRes] = await Promise.all([
      readQueueSnapshot(QUEUE_MEDIA_FAST, getMediaFastQueue()),
      readQueueSnapshot(QUEUE_MEDIA_RENDER, getMediaRenderQueue()),
    ]);

    const queues = [fastRes.snapshot, renderRes.snapshot];
    const totalWorkers = Math.max(
      fastRes.snapshot.workerCount,
      renderRes.snapshot.workerCount,
    );
    const failedJobs = [...fastRes.failedJobs, ...renderRes.failedJobs]
      .sort((a, b) =>
        String(b.finishedOn ?? b.timestamp ?? "").localeCompare(
          String(a.finishedOn ?? a.timestamp ?? ""),
        ),
      )
      .slice(0, 20);

    const status: "healthy" | "degraded" | "no_workers" =
      fastRes.snapshot.paused || renderRes.snapshot.paused
        ? "degraded"
        : totalWorkers === 0
          ? "no_workers"
          : "healthy";

    return NextResponse.json({
      status,
      checkedAt,
      redis: { ok: true, latencyMs: redisLatencyMs, error: null },
      queues,
      totalWorkers,
      failedJobs,
    });
  } catch (err) {
    console.error("[GET /api/admin/health]", err);
    return NextResponse.json({
      status: "offline",
      checkedAt: new Date().toISOString(),
      redis: {
        ok: false,
        latencyMs: null,
        error: sanitizeErrorText(
          err instanceof Error ? err.message : "Failed to inspect queue health",
        ),
      },
      queues: [],
      totalWorkers: 0,
      failedJobs: [],
    });
  }
}

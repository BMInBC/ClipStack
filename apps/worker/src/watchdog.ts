import { randomUUID } from "node:crypto";
import { readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ProjectSseEvent } from "@clipstack/shared";
import { COLLECTIONS, nowIso } from "@clipstack/shared/firestore";
import { refundProjectAnalysisCredits, type RefundResult } from "./credits.js";
import { db } from "./db.js";
import { mediaFastQueue, publishProjectEvent } from "./redis.js";

const WATCHDOG_INTERVAL_MS = Number.parseInt(
  process.env.PROJECT_WATCHDOG_INTERVAL_MS || "60000",
  10,
);
const ACTIVE_JOB_STALL_MS = Number.parseInt(
  process.env.PROJECT_STALL_ACTIVE_JOB_MS || String(15 * 60 * 1000),
  10,
);
const NO_JOB_STALL_MS = Number.parseInt(
  process.env.PROJECT_STALL_NO_JOB_MS || String(5 * 60 * 1000),
  10,
);
const STALE_WORK_DIR_MS = Number.parseInt(
  process.env.WORKDIR_CLEANUP_AGE_MS || String(6 * 60 * 60 * 1000),
  10,
);
const TRACKED_JOB_NAMES = new Set(["ingest", "transcribe", "analyze"]);

export interface QueueJobLike {
  name?: string;
  data?: unknown;
  attemptsMade?: number;
  opts?: { attempts?: number };
  discard?: () => void;
}

export interface StaleProjectRow {
  id: string;
  status: string;
  stale_ms: number;
}

export interface WatchdogDeps {
  markFailed?: (
    projectId: string,
    expectedStatus: string,
    message: string,
    fencedRunId: string,
  ) => Promise<boolean>;
  listStaleProjects?: (minStallMs: number) => Promise<StaleProjectRow[]>;
  publish?: (event: ProjectSseEvent) => Promise<void>;
  refund?: (projectId: string) => Promise<RefundResult>;
  getJobs?: (
    types: Array<"active" | "waiting" | "delayed" | "prioritized">,
    start: number,
    end: number,
  ) => Promise<QueueJobLike[]>;
  getActive?: (start: number, end: number) => Promise<QueueJobLike[]>;
  activeJobStallMs?: number;
  noJobStallMs?: number;
}

function getProjectId(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const id = (data as { projectId?: unknown }).projectId;
  return typeof id === "string" ? id : null;
}

function hasRemainingRetries(job: QueueJobLike): boolean {
  const maxAttempts = job.opts?.attempts ?? 1;
  const attemptsMade = job.attemptsMade ?? 0;
  return attemptsMade + 1 < maxAttempts;
}

async function cleanupStaleWorkDirs(): Promise<void> {
  const root = path.join(os.tmpdir(), "jobs");
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return;
  }
  const now = Date.now();
  for (const entry of entries) {
    const fullPath = path.join(root, entry);
    try {
      const info = await stat(fullPath);
      if (now - info.mtimeMs > STALE_WORK_DIR_MS) {
        await rm(fullPath, { recursive: true, force: true });
      }
    } catch {
      // best effort cleanup
    }
  }
}

async function defaultMarkFailed(
  projectId: string,
  expectedStatus: string,
  message: string,
  fencedRunId: string,
): Promise<boolean> {
  const ref = db.collection(COLLECTIONS.projects).doc(projectId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return false;
    if (snap.data()?.status !== expectedStatus) return false;
    tx.update(ref, {
      status: "failed",
      error_message: message,
      progress_percent: null,
      progress_label: null,
      pipeline_run_id: fencedRunId,
      updated_at: nowIso(),
    });
    return true;
  });
}

async function defaultListStaleProjects(minStallMs: number): Promise<StaleProjectRow[]> {
  const cutoffIso = new Date(Date.now() - minStallMs).toISOString();
  const snap = await db
    .collection(COLLECTIONS.projects)
    .where("status", "in", ["ingesting", "transcribing", "analyzing"])
    .where("updated_at", "<", cutoffIso)
    .limit(25)
    .get();
  const now = Date.now();
  return snap.docs.map((doc) => {
    const d = doc.data() as Record<string, unknown>;
    const updatedMs = Date.parse(String(d.updated_at ?? "")) || 0;
    return {
      id: doc.id,
      status: String(d.status ?? ""),
      stale_ms: Math.max(0, now - updatedMs),
    };
  });
}

export async function failStalledProject(
  projectId: string,
  expectedStatus: string,
  reason: string,
  deps?: WatchdogDeps,
): Promise<{ markedFailed: boolean; refunded: number }> {
  const markFailed = deps?.markFailed ?? defaultMarkFailed;
  const publish = deps?.publish ?? publishProjectEvent;
  const refund = deps?.refund ?? refundProjectAnalysisCredits;

  const message =
    "Processing stopped unexpectedly before finishing. Your video is saved — click Try again to restart.";
  const fencedRunId = `watchdog-failed-${randomUUID()}`;
  const updated = await markFailed(projectId, expectedStatus, message, fencedRunId);
  if (!updated) {
    return { markedFailed: false, refunded: 0 };
  }

  console.warn(
    `[worker:watchdog] Marked stalled project ${projectId} (${expectedStatus}) failed: ${reason}`,
  );
  await publish({
    type: "project.status",
    projectId,
    status: "failed",
    errorMessage: message,
    runId: fencedRunId,
    timestamp: nowIso(),
  }).catch(() => {});

  let refunded = 0;
  if (
    expectedStatus === "ingesting" ||
    expectedStatus === "transcribing" ||
    expectedStatus === "analyzing"
  ) {
    try {
      const refundResult = await refund(projectId);
      refunded = refundResult.refunded;
    } catch (refundErr) {
      console.error(
        `[worker:watchdog] Failed to refund analysis credits for project ${projectId}:`,
        refundErr instanceof Error ? refundErr.message : String(refundErr),
      );
    }
  }

  return { markedFailed: true, refunded };
}

export async function sweepStalledProjects(
  deps?: WatchdogDeps,
): Promise<{ failedProjects: string[]; refundedProjects: string[] }> {
  const listStale = deps?.listStaleProjects ?? defaultListStaleProjects;
  const getJobs =
    deps?.getJobs ??
    ((types, start, end) =>
      mediaFastQueue.getJobs(types, start, end) as unknown as Promise<
        QueueJobLike[]
      >);
  const getActive =
    deps?.getActive ??
    ((start, end) =>
      mediaFastQueue.getActive(start, end) as unknown as Promise<
        QueueJobLike[]
      >);
  const activeJobStallMs = deps?.activeJobStallMs ?? ACTIVE_JOB_STALL_MS;
  const noJobStallMs = deps?.noJobStallMs ?? NO_JOB_STALL_MS;

  const activeJobs = new Map<string, QueueJobLike>();
  const queuedJobs = new Set<string>();
  const delayedOrWaitingJobs = new Set<string>();
  const failedProjects: string[] = [];
  const refundedProjects: string[] = [];

  try {
    const jobs = await getJobs(
      ["waiting", "delayed", "prioritized"],
      0,
      500,
    );
    for (const job of jobs) {
      if (!job?.name || !TRACKED_JOB_NAMES.has(job.name)) continue;
      const projectId = getProjectId(job.data);
      if (!projectId) continue;
      queuedJobs.add(projectId);
      delayedOrWaitingJobs.add(projectId);
    }
  } catch (err) {
    console.warn(
      "[worker:watchdog] Could not inspect media-fast queue:",
      err instanceof Error ? err.message : String(err),
    );
    return { failedProjects, refundedProjects };
  }

  try {
    const active = await getActive(0, 500);
    for (const job of active) {
      if (!job?.name || !TRACKED_JOB_NAMES.has(job.name)) continue;
      const projectId = getProjectId(job.data);
      if (projectId) {
        activeJobs.set(projectId, job);
        queuedJobs.add(projectId);
      }
    }
  } catch (err) {
    console.warn(
      "[worker:watchdog] Could not inspect active media-fast jobs:",
      err instanceof Error ? err.message : String(err),
    );
  }

  const stale = await listStale(Math.min(activeJobStallMs, noJobStallMs));

  for (const row of stale) {
    const activeJob = activeJobs.get(row.id);
    const isActive = Boolean(activeJob);

    if (delayedOrWaitingJobs.has(row.id)) continue;
    if (!isActive && queuedJobs.has(row.id)) continue;
    if (isActive && activeJob && hasRemainingRetries(activeJob)) continue;
    if (isActive && row.stale_ms < activeJobStallMs) continue;
    if (!isActive && row.stale_ms < noJobStallMs) continue;

    if (activeJob && typeof activeJob.discard === "function") {
      try {
        activeJob.discard();
      } catch {
        // non-fatal
      }
    }

    const reason = isActive
      ? `active job silent for ${Math.round(row.stale_ms / 60000)}m`
      : `no queued job for ${Math.round(row.stale_ms / 60000)}m`;

    const outcome = await failStalledProject(row.id, row.status, reason, deps);
    if (outcome.markedFailed) {
      failedProjects.push(row.id);
      if (outcome.refunded > 0) {
        refundedProjects.push(row.id);
      }
    }
  }

  return { failedProjects, refundedProjects };
}

export function startProjectWatchdog(): NodeJS.Timeout {
  const safeInterval =
    Number.isFinite(WATCHDOG_INTERVAL_MS) && WATCHDOG_INTERVAL_MS >= 10_000
      ? WATCHDOG_INTERVAL_MS
      : 60_000;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await sweepStalledProjects();
      await cleanupStaleWorkDirs();
    } catch (err) {
      console.warn(
        "[worker:watchdog] Sweep error:",
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), safeInterval);
  timer.unref?.();
  return timer;
}

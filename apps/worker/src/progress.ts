import {
  formatUserFriendlyError,
  type ProjectSseEvent,
  type ProjectStatus,
} from "@clipstack/shared";
import { COLLECTIONS, nowIso } from "@clipstack/shared/firestore";
import { db } from "./db.js";
import { publishProjectEvent } from "./redis.js";

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

export interface ProgressDeps {
  getProjectRunId?: (projectId: string) => Promise<{ exists: boolean; pipeline_run_id: string | null }>;
  updateProjectIfActive?: (
    projectId: string,
    runId: string | null,
    patch: Record<string, unknown>,
  ) => Promise<boolean>;
  publish?: (event: ProjectSseEvent) => Promise<void>;
}

async function defaultGetProjectRunId(projectId: string) {
  const snap = await db.collection(COLLECTIONS.projects).doc(projectId).get();
  if (!snap.exists) return { exists: false, pipeline_run_id: null };
  const raw = snap.data()?.pipeline_run_id;
  return {
    exists: true,
    pipeline_run_id: typeof raw === "string" ? raw : null,
  };
}

async function defaultUpdateProjectIfActive(
  projectId: string,
  runId: string | null,
  patch: Record<string, unknown>,
): Promise<boolean> {
  const ref = db.collection(COLLECTIONS.projects).doc(projectId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return false;
    const current = snap.data()?.pipeline_run_id;
    if (runId !== null && current !== null && current !== undefined && current !== runId) {
      return false;
    }
    tx.update(ref, patch);
    return true;
  });
}

/**
 * Returns true if the given runId is still the active pipeline run for this
 * project (or if no runId / no pipeline_run_id is recorded).
 */
export async function isActivePipelineRun(
  projectId: string,
  runId?: string,
  deps?: ProgressDeps,
): Promise<boolean> {
  const getRun = deps?.getProjectRunId ?? defaultGetProjectRunId;
  const info = await getRun(projectId);
  if (!info.exists) return false;
  const current = info.pipeline_run_id;
  if (typeof current === "string" && current.startsWith("watchdog-failed-")) {
    return false;
  }
  if (!runId) return true;
  return current === null || current === undefined || current === runId;
}

/**
 * Persists stage progress and broadcasts it over Redis SSE.
 */
export async function reportStageProgress(
  projectId: string,
  status: ProjectStatus,
  percent: number,
  stageLabel: string,
  opts?: { runId?: string; reset?: boolean },
  deps?: ProgressDeps,
): Promise<boolean> {
  const pct = clampPercent(percent);
  const label = stageLabel.slice(0, 200);
  const timestamp = nowIso();
  const runId = opts?.runId ?? null;
  const update = deps?.updateProjectIfActive ?? defaultUpdateProjectIfActive;
  const publish = deps?.publish ?? publishProjectEvent;

  let persisted = true;
  try {
    const updated = await update(projectId, runId, {
      status,
      progress_percent: pct,
      progress_label: label,
      error_message: null,
      updated_at: timestamp,
    });
    if (runId && !updated) {
      return false;
    }
  } catch (err) {
    persisted = false;
    console.warn(
      `[worker:progress] Failed to persist progress for ${projectId}:`,
      err instanceof Error ? err.message : String(err),
    );
  }

  if (!persisted && runId) {
    return false;
  }

  await publish({
    type: "project.status",
    projectId,
    status,
    percent: pct,
    stageLabel: label,
    ...(opts?.runId ? { runId: opts.runId } : {}),
    ...(opts?.reset ? { reset: true } : {}),
    timestamp,
  }).catch((err) => {
    console.warn(
      `[worker:progress] Failed to publish progress for ${projectId}:`,
      err instanceof Error ? err.message : String(err),
    );
  });

  return true;
}

export interface ProgressReporter {
  emit: (
    percent: number,
    stageLabel: string,
    opts?: { reset?: boolean },
  ) => Promise<boolean>;
  getState: () => { percent: number; label: string };
  startHeartbeat: (intervalMs?: number) => void;
  stop: () => void;
}

export function createProgressReporter(params: {
  projectId: string;
  status: ProjectStatus;
  runId?: string;
  initialPercent?: number;
  initialLabel?: string;
  deps?: ProgressDeps;
}): ProgressReporter {
  let percent = clampPercent(params.initialPercent ?? 1);
  let label = (params.initialLabel ?? "Starting...").slice(0, 200);
  let lastRealChangeAt = Date.now();
  const maxSilentMs = Number(
    process.env.WORKER_MAX_SILENT_MS || 5 * 60 * 1000,
  );
  let timer: NodeJS.Timeout | null = null;
  const update = params.deps?.updateProjectIfActive ?? defaultUpdateProjectIfActive;

  const send = async (reset?: boolean) =>
    reportStageProgress(
      params.projectId,
      params.status,
      percent,
      label,
      {
        ...(params.runId ? { runId: params.runId } : {}),
        ...(reset ? { reset: true } : {}),
      },
      params.deps,
    );

  const touchAlive = async () => {
    if (Date.now() - lastRealChangeAt >= maxSilentMs) {
      return;
    }
    try {
      await update(params.projectId, params.runId ?? null, {
        updated_at: nowIso(),
      });
    } catch {
      // ignore heartbeat failures
    }
  };

  return {
    async emit(
      nextPercent: number,
      nextLabel: string,
      opts?: { reset?: boolean },
    ) {
      const nextPct = clampPercent(nextPercent);
      const nextLbl = nextLabel.slice(0, 200);
      if (nextPct !== percent || nextLbl !== label || opts?.reset) {
        lastRealChangeAt = Date.now();
      }
      percent = nextPct;
      label = nextLbl;
      return send(opts?.reset);
    },
    getState() {
      return { percent, label };
    },
    startHeartbeat(intervalMs = Number(process.env.WORKER_HEARTBEAT_MS || 10_000)) {
      if (timer) return;
      const ms = Number.isFinite(intervalMs) && intervalMs >= 1000 ? intervalMs : 10_000;
      timer = setInterval(() => {
        void touchAlive();
      }, ms);
      timer.unref?.();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}

export async function markProjectFailed(
  projectId: string,
  rawMessage: string,
  opts?: { runId?: string },
  deps?: ProgressDeps,
): Promise<boolean> {
  const sanitizedRaw = rawMessage.slice(0, 1000);
  console.error(
    `[worker:progress] Project ${projectId} failed${opts?.runId ? ` (run=${opts.runId})` : ""}: ${sanitizedRaw}`,
  );
  const message = formatUserFriendlyError(sanitizedRaw, {
    context: "processing",
  }).slice(0, 1000);
  const runId = opts?.runId ?? null;
  const update = deps?.updateProjectIfActive ?? defaultUpdateProjectIfActive;
  const publish = deps?.publish ?? publishProjectEvent;

  try {
    const updated = await update(projectId, runId, {
      status: "failed",
      error_message: message,
      progress_percent: null,
      progress_label: null,
      updated_at: nowIso(),
    });
    if (runId && !updated) {
      return false;
    }
  } catch (err) {
    console.error(
      `[worker:progress] Failed to mark project ${projectId} failed:`,
      err instanceof Error ? err.message : String(err),
    );
    if (runId) return false;
  }

  await publish({
    type: "project.status",
    projectId,
    status: "failed",
    errorMessage: message,
    ...(opts?.runId ? { runId: opts.runId } : {}),
    timestamp: nowIso(),
  }).catch(() => {});

  return true;
}

export async function markProjectReady(
  projectId: string,
  stageLabel = "All clips ready",
  opts?: { runId?: string },
  deps?: ProgressDeps,
): Promise<boolean> {
  const runId = opts?.runId ?? null;
  const update = deps?.updateProjectIfActive ?? defaultUpdateProjectIfActive;
  const publish = deps?.publish ?? publishProjectEvent;

  const updated = await update(projectId, runId, {
    status: "ready",
    error_message: null,
    progress_percent: 100,
    progress_label: stageLabel,
    updated_at: nowIso(),
  });
  if (runId && !updated) {
    return false;
  }

  await publish({
    type: "project.status",
    projectId,
    status: "ready",
    percent: 100,
    stageLabel,
    ...(opts?.runId ? { runId: opts.runId } : {}),
    timestamp: nowIso(),
  }).catch(() => {});

  return true;
}

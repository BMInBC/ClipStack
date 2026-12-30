export const STUCK_THRESHOLDS_MINUTES: Record<string, number> = {
  uploading: 60,
  ingesting: 30,
  transcribing: 25,
  analyzing: 20,
};

export interface ProjectStuckEvaluation {
  isStuck: boolean;
  stuckMinutes: number;
  thresholdMinutes: number | null;
}

/**
 * Flags projects that have remained in a processing stage past its threshold.
 */
export function evaluateProjectStuckStatus(params: {
  status: string;
  stageStartedAt?: string | null;
  updatedAt?: string | null;
  createdAt?: string | null;
  nowMs?: number;
}): ProjectStuckEvaluation {
  const thresholdMinutes = STUCK_THRESHOLDS_MINUTES[params.status] ?? null;
  if (thresholdMinutes === null) {
    return { isStuck: false, stuckMinutes: 0, thresholdMinutes: null };
  }

  const nowMs = params.nowMs ?? Date.now();
  const rawTimestamp =
    params.stageStartedAt || params.updatedAt || params.createdAt || null;
  if (!rawTimestamp) {
    return { isStuck: false, stuckMinutes: 0, thresholdMinutes };
  }
  const startedMs = Date.parse(rawTimestamp);
  if (!Number.isFinite(startedMs)) {
    return { isStuck: false, stuckMinutes: 0, thresholdMinutes };
  }
  const elapsedMinutes = Math.max(0, Math.floor((nowMs - startedMs) / 60_000));
  return {
    isStuck: elapsedMinutes >= thresholdMinutes,
    stuckMinutes: elapsedMinutes,
    thresholdMinutes,
  };
}

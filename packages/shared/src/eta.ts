export const UPLOAD_SPEED_WINDOW_MS = 15_000;
export const UPLOAD_WARMUP_MS = 3_000;
export const UPLOAD_STALL_THRESHOLD_MS = 5_000;
export const MIN_PROCESSING_STAGE_SAMPLES = 5;

export type PipelineTimingStage = "ingesting" | "transcribing" | "analyzing";

export const PIPELINE_TIMING_STAGES: readonly PipelineTimingStage[] = [
  "ingesting",
  "transcribing",
  "analyzing",
];

export type UploadEtaState =
  | "calculating"
  | "uploading"
  | "stalled"
  | "retrying"
  | "finishing";

export interface UploadEtaSnapshot {
  state: UploadEtaState;
  bytesSent: number;
  totalBytes: number;
  bytesLeft: number;
  percent: number;
  speedBytesPerSec: number | null;
  etaSeconds: number | null;
  label: string;
}

interface ByteSample {
  atMs: number;
  bytes: number;
}

/**
 * Formats a rounded upload time-remaining label such as "About 3 minutes left".
 * Intentionally avoids exact seconds so estimates stay honest.
 */
export function formatUploadEtaLabel(etaSeconds: number): string {
  if (!Number.isFinite(etaSeconds) || etaSeconds < 0) {
    return "Calculating...";
  }
  if (etaSeconds < 15) {
    return "Less than 15 seconds left";
  }
  if (etaSeconds < 45) {
    const rounded = Math.max(15, Math.round(etaSeconds / 15) * 15);
    return `About ${rounded} seconds left`;
  }
  if (etaSeconds < 90) {
    return "About 1 minute left";
  }
  const minutes = Math.round(etaSeconds / 60);
  if (minutes < 60) {
    return `About ${minutes} minutes left`;
  }
  const hours = minutes / 60;
  if (hours < 1.25) {
    return "About 1 hour left";
  }
  const roundedHours = Math.round(hours);
  if (roundedHours <= 1) {
    return "About 1 hour left";
  }
  return `About ${roundedHours} hours left`;
}

/**
 * Formats byte count strictly in decimal/binary MB for upload progress display.
 */
export function formatUploadMb(bytes: number): string {
  const safe = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  const mb = safe / (1024 * 1024);
  if (mb >= 100) return `${mb.toFixed(0)} MB`;
  return `${mb.toFixed(1)} MB`;
}

/**
 * Tracks monotonic unique file bytes sent across multipart chunks using a
 * sliding 15-second speed window. Retried bytes are never counted twice.
 */
export class UploadEtaTracker {
  private readonly totalBytes: number;
  private readonly startedAtMs: number;
  private readonly speedWindowMs: number;
  private readonly warmupMs: number;
  private readonly stallThresholdMs: number;
  private readonly samples: ByteSample[] = [];
  private currentBytes: number;
  private lastProgressAtMs: number;

  constructor(params: {
    totalBytes: number;
    initialBytes?: number;
    startedAtMs: number;
    speedWindowMs?: number;
    warmupMs?: number;
    stallThresholdMs?: number;
  }) {
    this.totalBytes = Math.max(0, params.totalBytes);
    this.startedAtMs = params.startedAtMs;
    this.speedWindowMs = params.speedWindowMs ?? UPLOAD_SPEED_WINDOW_MS;
    this.warmupMs = params.warmupMs ?? UPLOAD_WARMUP_MS;
    this.stallThresholdMs = params.stallThresholdMs ?? UPLOAD_STALL_THRESHOLD_MS;
    this.currentBytes = Math.min(
      this.totalBytes,
      Math.max(0, params.initialBytes ?? 0),
    );
    this.lastProgressAtMs = params.startedAtMs;
    this.samples.push({ atMs: params.startedAtMs, bytes: this.currentBytes });
  }

  /**
   * Records current unique bytes sent (completed parts + max progress of
   * incomplete parts). Decreases are ignored so retries never double-count.
   */
  record(uniqueBytesSent: number, nowMs: number): void {
    const clamped = Math.min(this.totalBytes, Math.max(0, uniqueBytesSent));
    if (clamped > this.currentBytes) {
      this.currentBytes = clamped;
      this.lastProgressAtMs = nowMs;
      const last = this.samples[this.samples.length - 1];
      if (last && last.atMs === nowMs) {
        last.bytes = clamped;
      } else {
        this.samples.push({ atMs: nowMs, bytes: clamped });
      }
    }
    this.prune(nowMs);
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.speedWindowMs;
    // Keep at most one sample at or before `cutoff` so we can interpolate the
    // exact byte count at the start of the 15-second window.
    let dropCount = 0;
    while (
      dropCount + 1 < this.samples.length &&
      this.samples[dropCount + 1]!.atMs <= cutoff
    ) {
      dropCount += 1;
    }
    if (dropCount > 0) {
      this.samples.splice(0, dropCount);
    }
  }

  private computeWindowSpeed(nowMs: number): number {
    this.prune(nowMs);
    if (this.samples.length === 0) return 0;

    const cutoff = nowMs - this.speedWindowMs;
    const first = this.samples[0]!;
    if (first.atMs >= nowMs) return 0;

    let windowStartMs = first.atMs;
    let windowStartBytes = first.bytes;

    if (first.atMs < cutoff) {
      const next = this.samples[1];
      if (next && next.atMs > first.atMs) {
        const span = Math.min(next.atMs, nowMs) - first.atMs;
        if (next.atMs <= nowMs) {
          const ratio = (cutoff - first.atMs) / (next.atMs - first.atMs);
          windowStartBytes = first.bytes + ratio * (next.bytes - first.bytes);
        } else if (span > 0) {
          const ratio = (cutoff - first.atMs) / (nowMs - first.atMs);
          windowStartBytes = first.bytes + ratio * (this.currentBytes - first.bytes);
        }
        windowStartMs = cutoff;
      } else {
        // No new bytes since `first` (which is older than the 15s window)
        return 0;
      }
    }

    const elapsedSec = (nowMs - windowStartMs) / 1000;
    if (elapsedSec <= 0) return 0;
    const deltaBytes = Math.max(0, this.currentBytes - windowStartBytes);
    return deltaBytes / elapsedSec;
  }

  snapshot(nowMs: number, opts?: { retrying?: boolean; percentOverride?: number }): UploadEtaSnapshot {
    const bytesSent = Math.min(this.totalBytes, Math.max(0, this.currentBytes));
    const bytesLeft = Math.max(0, this.totalBytes - bytesSent);
    const computedPct =
      this.totalBytes > 0
        ? Math.min(99, Math.round((bytesSent / this.totalBytes) * 100))
        : 0;
    const percent = opts?.percentOverride ?? computedPct;

    if (bytesLeft === 0 && this.totalBytes > 0) {
      return {
        state: "finishing",
        bytesSent,
        totalBytes: this.totalBytes,
        bytesLeft: 0,
        percent: Math.max(percent, 99),
        speedBytesPerSec: null,
        etaSeconds: 0,
        label: "Finishing upload...",
      };
    }

    if (opts?.retrying) {
      return {
        state: "retrying",
        bytesSent,
        totalBytes: this.totalBytes,
        bytesLeft,
        percent,
        speedBytesPerSec: null,
        etaSeconds: null,
        label: "Retrying",
      };
    }

    const elapsedSinceStart = Math.max(0, nowMs - this.startedAtMs);
    if (elapsedSinceStart < this.warmupMs) {
      return {
        state: "calculating",
        bytesSent,
        totalBytes: this.totalBytes,
        bytesLeft,
        percent,
        speedBytesPerSec: null,
        etaSeconds: null,
        label: "Calculating...",
      };
    }

    const idleMs = Math.max(0, nowMs - this.lastProgressAtMs);
    const speed = this.computeWindowSpeed(nowMs);
    if (idleMs >= this.stallThresholdMs || speed <= 0) {
      return {
        state: "stalled",
        bytesSent,
        totalBytes: this.totalBytes,
        bytesLeft,
        percent,
        speedBytesPerSec: 0,
        etaSeconds: null,
        label: "Connection slow or paused",
      };
    }

    const etaSeconds = bytesLeft / speed;
    return {
      state: "uploading",
      bytesSent,
      totalBytes: this.totalBytes,
      bytesLeft,
      percent,
      speedBytesPerSec: speed,
      etaSeconds,
      label: formatUploadEtaLabel(etaSeconds),
    };
  }
}

export interface StageTimingSample {
  stage: PipelineTimingStage;
  videoDurationSec: number;
  durationMs: number;
  queueWaitMs: number;
}

export interface ProcessingTimeEstimate {
  minMinutes: number;
  maxMinutes: number;
  label: string;
  includesQueue: boolean;
  sampleCount: number;
  takingLonger: boolean;
}

export function getSimilarVideoDurationBounds(durationSec: number): {
  minSec: number;
  maxSec: number;
} {
  const safe = Math.max(0, durationSec);
  const minSec = Math.min(safe * 0.5, Math.max(0, safe - 60));
  const maxSec = Math.max(safe * 2, safe + 60);
  return { minSec, maxSec };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const idx = (sorted.length - 1) * Math.min(1, Math.max(0, p));
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo]!;
  const weight = idx - lo;
  return sorted[lo]! * (1 - weight) + sorted[hi]! * weight;
}

export function formatProcessingRangeLabel(params: {
  minMs: number;
  maxMs: number;
  includesQueue?: boolean;
}): { minMinutes: number; maxMinutes: number; label: string } {
  const safeMinMs = Math.max(0, params.minMs);
  const safeMaxMs = Math.max(safeMinMs, params.maxMs);
  const suffix = params.includesQueue ? " (incl. queue)" : "";

  if (safeMaxMs < 90_000) {
    return {
      minMinutes: 0,
      maxMinutes: 2,
      label: `Usually under 2 min${suffix}`,
    };
  }

  let minMinutes = Math.max(1, Math.floor(safeMinMs / 60_000));
  let maxMinutes = Math.max(minMinutes, Math.ceil(safeMaxMs / 60_000));
  // Never show a single exact number; always express a range.
  if (maxMinutes <= minMinutes) {
    maxMinutes = minMinutes + 1;
  }

  if (minMinutes >= 60) {
    const minHr = Math.max(1, Math.floor(minMinutes / 60));
    const maxHr = Math.max(minHr + 1, Math.ceil(maxMinutes / 60));
    return {
      minMinutes,
      maxMinutes,
      label: `Usually ${minHr}–${maxHr} hr${suffix}`,
    };
  }

  return {
    minMinutes,
    maxMinutes,
    label: `Usually ${minMinutes}–${maxMinutes} min${suffix}`,
  };
}

/**
 * Computes a rough remaining time range from historical completed timings of
 * similar-length videos, including queue wait time.
 * Returns null if video duration is unknown or any remaining stage lacks
 * enough history (`minSamplesPerStage`).
 */
export function estimateProcessingTimeRange(params: {
  currentStage: PipelineTimingStage;
  videoDurationSec: number | null | undefined;
  samples: StageTimingSample[];
  queueState: "active" | "waiting" | "delayed" | "none";
  jobsAhead?: number;
  concurrency?: number;
  elapsedInCurrentStageMs?: number;
  minSamplesPerStage?: number;
}): ProcessingTimeEstimate | null {
  const durationSec = params.videoDurationSec;
  if (
    durationSec === null ||
    durationSec === undefined ||
    !Number.isFinite(durationSec) ||
    durationSec <= 0
  ) {
    return null;
  }

  const stageIdx = PIPELINE_TIMING_STAGES.indexOf(params.currentStage);
  if (stageIdx < 0) return null;

  const remainingStages = PIPELINE_TIMING_STAGES.slice(stageIdx);
  const minSamples = params.minSamplesPerStage ?? MIN_PROCESSING_STAGE_SAMPLES;
  const bounds = getSimilarVideoDurationBounds(durationSec);
  const concurrency = Math.max(1, params.concurrency ?? 2);
  const jobsAhead = Math.max(0, params.jobsAhead ?? 0);
  const isWaiting =
    params.queueState === "waiting" || params.queueState === "delayed";
  const elapsedMs = Math.max(0, params.elapsedInCurrentStageMs ?? 0);

  let totalLowMs = 0;
  let totalHighMs = 0;
  let minSampleCount = Number.POSITIVE_INFINITY;
  let hasQueueWait = isWaiting;

  for (let i = 0; i < remainingStages.length; i++) {
    const stage = remainingStages[i]!;
    const matching = params.samples.filter(
      (s) =>
        s.stage === stage &&
        Number.isFinite(s.videoDurationSec) &&
        s.videoDurationSec >= bounds.minSec &&
        s.videoDurationSec <= bounds.maxSec &&
        Number.isFinite(s.durationMs) &&
        s.durationMs > 0,
    );

    if (matching.length < minSamples) {
      return null;
    }
    minSampleCount = Math.min(minSampleCount, matching.length);

    const durations = matching.map((s) => s.durationMs).sort((a, b) => a - b);
    const queueWaits = matching
      .map((s) => Math.max(0, s.queueWaitMs || 0))
      .sort((a, b) => a - b);

    const stageLow = percentile(durations, 0.25);
    const stageHigh = percentile(durations, 0.8);
    const waitLow = percentile(queueWaits, 0.25);
    const waitHigh = percentile(queueWaits, 0.8);

    if (i === 0) {
      if (isWaiting) {
        // Estimate wait ahead from queue depth + concurrency and historical wait.
        const waves = Math.max(1, (jobsAhead + 1) / concurrency);
        totalLowMs += Math.max(waitLow, stageLow * Math.max(0, waves - 0.5));
        totalHighMs += Math.max(waitHigh, stageHigh * waves);
        totalLowMs += stageLow;
        totalHighMs += stageHigh;
      } else {
        const remainingLow = Math.max(0, stageLow - elapsedMs);
        const remainingHigh = stageHigh - elapsedMs;
        totalLowMs += remainingLow;
        totalHighMs += remainingHigh;
      }
    } else {
      if (waitHigh >= 10_000) {
        hasQueueWait = true;
      }
      totalLowMs += stageLow + waitLow;
      totalHighMs += stageHigh + waitHigh;
    }
  }

  // If the current active stage has already run past its historical high bound,
  // avoid pretending a tiny or zero remaining time is accurate.
  if (!isWaiting && totalHighMs <= 0) {
    return {
      minMinutes: 0,
      maxMinutes: 0,
      label: "Taking a bit longer than usual",
      includesQueue: hasQueueWait,
      sampleCount: Number.isFinite(minSampleCount) ? minSampleCount : 0,
      takingLonger: true,
    };
  }

  const formatted = formatProcessingRangeLabel({
    minMs: Math.max(0, totalLowMs),
    maxMs: Math.max(15_000, totalHighMs),
    includesQueue: hasQueueWait,
  });

  return {
    minMinutes: formatted.minMinutes,
    maxMinutes: formatted.maxMinutes,
    label: formatted.label,
    includesQueue: hasQueueWait,
    sampleCount: Number.isFinite(minSampleCount) ? minSampleCount : 0,
    takingLonger: false,
  };
}

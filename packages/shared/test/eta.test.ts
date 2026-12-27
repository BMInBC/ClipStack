import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  estimateProcessingTimeRange,
  formatProcessingRangeLabel,
  formatUploadEtaLabel,
  formatUploadMb,
  type StageTimingSample,
  UploadEtaTracker,
} from "../src/eta.js";

const MB = 1024 * 1024;

describe("UploadEtaTracker", () => {
  it("shows Calculating... during the first few seconds", () => {
    const tracker = new UploadEtaTracker({
      totalBytes: 100 * MB,
      startedAtMs: 0,
    });
    tracker.record(5 * MB, 1000);
    const snap = tracker.snapshot(2500);
    assert.equal(snap.state, "calculating");
    assert.equal(snap.label, "Calculating...");
    assert.equal(snap.bytesSent, 5 * MB);
    assert.equal(snap.percent, 5);
  });

  it("uses bytes sent over the last 15 seconds to estimate ETA", () => {
    const tracker = new UploadEtaTracker({
      totalBytes: 200 * MB,
      startedAtMs: 0,
    });
    // First 10s: fast upload (10 MB/s -> 100 MB)
    tracker.record(100 * MB, 10_000);
    // Next 15s (10s -> 25s): slow down to 1 MB/s (15 MB over 15s)
    tracker.record(105 * MB, 15_000);
    tracker.record(110 * MB, 20_000);
    tracker.record(115 * MB, 25_000);

    const snap = tracker.snapshot(25_000);
    assert.equal(snap.state, "uploading");
    assert.ok(snap.speedBytesPerSec !== null);
    // Speed over last 15s should be ~1 MB/s, not the earlier 10 MB/s
    assert.ok(
      Math.abs(snap.speedBytesPerSec - MB) < 0.05 * MB,
      `Expected ~1 MB/s, got ${(snap.speedBytesPerSec / MB).toFixed(2)} MB/s`,
    );
    // 85 MB left at 1 MB/s -> ~85s -> "About 1 minute left"
    assert.equal(snap.label, "About 1 minute left");
  });

  it("rounds ETA labels naturally", () => {
    assert.equal(formatUploadEtaLabel(10), "Less than 15 seconds left");
    assert.equal(formatUploadEtaLabel(32), "About 30 seconds left");
    assert.equal(formatUploadEtaLabel(70), "About 1 minute left");
    assert.equal(formatUploadEtaLabel(185), "About 3 minutes left");
    assert.equal(formatUploadEtaLabel(3600), "About 1 hour left");
  });

  it("does not double-count retried bytes or move backward", () => {
    const tracker = new UploadEtaTracker({
      totalBytes: 100 * MB,
      startedAtMs: 0,
    });
    tracker.record(20 * MB, 5_000);
    // Simulated retry drops reported progress back to 5 MB then 15 MB
    tracker.record(5 * MB, 6_000);
    tracker.record(15 * MB, 7_000);
    const snapDuringRetry = tracker.snapshot(7_000, { retrying: true });
    assert.equal(snapDuringRetry.state, "retrying");
    assert.equal(snapDuringRetry.label, "Retrying");
    assert.equal(snapDuringRetry.bytesSent, 20 * MB);

    // Moves past previous high-water mark to 25 MB at 10s
    tracker.record(25 * MB, 10_000);
    const snapAfter = tracker.snapshot(10_000);
    assert.equal(snapAfter.bytesSent, 25 * MB);
    assert.equal(snapAfter.bytesLeft, 75 * MB);
    // Overall 25 MB in 10s = 2.5 MB/s -> 75 MB / 2.5 = 30s
    assert.ok(
      snapAfter.speedBytesPerSec !== null &&
        Math.abs(snapAfter.speedBytesPerSec - 2.5 * MB) < 0.05 * MB,
    );
  });

  it("shows Connection slow or paused when nothing moves", () => {
    const tracker = new UploadEtaTracker({
      totalBytes: 100 * MB,
      startedAtMs: 0,
    });
    tracker.record(10 * MB, 1_000);
    const snap = tracker.snapshot(7_000);
    assert.equal(snap.state, "stalled");
    assert.equal(snap.label, "Connection slow or paused");
    assert.equal(snap.etaSeconds, null);
  });

  it("formats MB sent cleanly", () => {
    assert.equal(formatUploadMb(12.4 * MB), "12.4 MB");
    assert.equal(formatUploadMb(150.2 * MB), "150 MB");
  });
});

describe("estimateProcessingTimeRange", () => {
  const makeSamples = (
    stage: StageTimingSample["stage"],
    videoDurationSec: number,
    durationMsList: number[],
    queueWaitMs = 5_000,
  ): StageTimingSample[] =>
    durationMsList.map((durationMs) => ({
      stage,
      videoDurationSec,
      durationMs,
      queueWaitMs,
    }));

  it("returns null when video duration is unknown", () => {
    const res = estimateProcessingTimeRange({
      currentStage: "ingesting",
      videoDurationSec: null,
      samples: [],
      queueState: "active",
    });
    assert.equal(res, null);
  });

  it("returns null when any remaining stage lacks enough history", () => {
    const samples: StageTimingSample[] = [
      ...makeSamples("ingesting", 600, [60_000, 70_000, 80_000, 90_000, 100_000]),
      ...makeSamples("transcribing", 600, [60_000, 70_000, 80_000, 90_000, 100_000]),
      // Only 4 samples for analyzing (need 5)
      ...makeSamples("analyzing", 600, [60_000, 70_000, 80_000, 90_000]),
    ];
    const res = estimateProcessingTimeRange({
      currentStage: "ingesting",
      videoDurationSec: 600,
      samples,
      queueState: "active",
    });
    assert.equal(res, null);
  });

  it("ignores dissimilar video lengths when matching history", () => {
    const samples: StageTimingSample[] = [
      ...makeSamples("analyzing", 3600, [600_000, 620_000, 640_000, 660_000, 680_000]),
      ...makeSamples("analyzing", 180, [30_000, 40_000]),
    ];
    const res = estimateProcessingTimeRange({
      currentStage: "analyzing",
      videoDurationSec: 180,
      samples,
      queueState: "active",
    });
    assert.equal(res, null);
  });

  it("returns a hedged range (never exact) when enough similar history exists", () => {
    const samples: StageTimingSample[] = [
      ...makeSamples("transcribing", 600, [60_000, 75_000, 90_000, 105_000, 120_000]),
      ...makeSamples("analyzing", 600, [90_000, 110_000, 120_000, 140_000, 160_000]),
    ];
    const res = estimateProcessingTimeRange({
      currentStage: "transcribing",
      videoDurationSec: 600,
      samples,
      queueState: "active",
      elapsedInCurrentStageMs: 0,
    });
    assert.ok(res !== null);
    assert.equal(res.takingLonger, false);
    assert.equal(res.includesQueue, false);
    assert.ok(res.maxMinutes > res.minMinutes, "Estimate must always be a range");
    assert.match(res.label, /^Usually \d+–\d+ min$/);
  });

  it("includes queue wait time when job is waiting", () => {
    const samples: StageTimingSample[] = [
      ...makeSamples("analyzing", 600, [120_000, 130_000, 140_000, 150_000, 160_000], 30_000),
    ];
    const active = estimateProcessingTimeRange({
      currentStage: "analyzing",
      videoDurationSec: 600,
      samples,
      queueState: "active",
      jobsAhead: 0,
      concurrency: 2,
    });
    const waiting = estimateProcessingTimeRange({
      currentStage: "analyzing",
      videoDurationSec: 600,
      samples,
      queueState: "waiting",
      jobsAhead: 4,
      concurrency: 2,
    });
    assert.ok(active !== null && waiting !== null);
    assert.equal(waiting.includesQueue, true);
    assert.ok(waiting.maxMinutes > active.maxMinutes);
    assert.ok(waiting.label.includes("(incl. queue)"));
  });

  it("handles stages running past their historical high bound honestly", () => {
    const samples: StageTimingSample[] = [
      ...makeSamples("analyzing", 600, [60_000, 70_000, 80_000, 90_000, 100_000]),
    ];
    const res = estimateProcessingTimeRange({
      currentStage: "analyzing",
      videoDurationSec: 600,
      samples,
      queueState: "active",
      elapsedInCurrentStageMs: 300_000,
    });
    assert.ok(res !== null);
    assert.equal(res.takingLonger, true);
    assert.equal(res.label, "Taking a bit longer than usual");
  });

  it("always formats ranges and never single exact values", () => {
    assert.equal(
      formatProcessingRangeLabel({ minMs: 40_000, maxMs: 70_000 }).label,
      "Usually under 2 min",
    );
    assert.equal(
      formatProcessingRangeLabel({ minMs: 120_000, maxMs: 120_000 }).label,
      "Usually 2–3 min",
    );
    assert.equal(
      formatProcessingRangeLabel({ minMs: 180_000, maxMs: 360_000, includesQueue: true }).label,
      "Usually 3–6 min (incl. queue)",
    );
  });
});

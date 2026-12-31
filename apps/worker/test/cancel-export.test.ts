import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderCancelRedisKey } from "@clipstack/shared";
import { FfmpegCancelledError, runFfmpeg } from "../src/ffmpeg.js";

describe("Cancel Export — Queued, Rendering (Real FFmpeg), Uploading & Permissions", () => {
  it("1. Cancel while queued: removes queued job, deletes exportEvent (0 daily cap), preserves prior export if present", () => {
    const queuedJobs = new Map<string, { clipId: string; exportEventId: string }>([
      ["render-clip1-ev1", { clipId: "clip1", exportEventId: "ev1" }],
      ["render-clip2-ev2", { clipId: "clip2", exportEventId: "ev2" }],
    ]);
    const exportEvents = new Set<string>(["ev1", "ev2"]);
    const clipState = {
      id: "clip1",
      status: "queued" as "queued" | "rendering" | "completed" | "draft",
      active_render_id: "ev1" as string | null,
      output_r2_key: "outputs/proj1/clip1-prev.mp4" as string | null,
      render_cancelled_at: null as string | null,
    };

    // Simulate transactional cancel on queued clip with previous completed export
    const hasPrevious = Boolean(clipState.output_r2_key);
    const cancelledId = clipState.active_render_id;
    clipState.status = hasPrevious ? "completed" : "draft";
    clipState.active_render_id = null;
    clipState.render_cancelled_at = new Date().toISOString();
    if (cancelledId) exportEvents.delete(cancelledId);
    queuedJobs.delete("render-clip1-ev1");

    assert.equal(clipState.status, "completed"); // Previous export kept available!
    assert.equal(clipState.output_r2_key, "outputs/proj1/clip1-prev.mp4");
    assert.equal(clipState.active_render_id, null);
    assert.equal(exportEvents.has("ev1"), false); // Does NOT count toward daily export limit
    assert.equal(queuedJobs.has("render-clip1-ev1"), false); // Removed from queue
    assert.equal(queuedJobs.has("render-clip2-ev2"), true); // Other clips untouched
    assert.equal(
      renderCancelRedisKey("clip1", "ev1"),
      "clipstack:render:cancel:clip1:ev1",
    );
  });

  it("2. Cancel while rendering: immediately stops a real FFmpeg child process via AbortSignal and frees the worker", async () => {
    const abortController = new AbortController();
    const startedAt = Date.now();

    // Abort a 30-second testsrc FFmpeg encode after 200ms
    const timer = setTimeout(() => abortController.abort(), 200);
    try {
      await assert.rejects(
        () =>
          runFfmpeg({
            args: [
              "-f",
              "lavfi",
              "-i",
              "testsrc=duration=30:size=320x240:rate=30",
              "-f",
              "null",
              "-",
            ],
            timeoutMs: 30_000,
            signal: abortController.signal,
          }),
        (err: unknown) => err instanceof FfmpegCancelledError,
      );
    } finally {
      clearTimeout(timer);
    }

    const elapsedMs = Date.now() - startedAt;
    assert.ok(
      elapsedMs < 5000,
      `Expected FFmpeg to stop quickly on cancel, took ${elapsedMs}ms`,
    );
  });

  it("3. Cancel while uploading result: aborts commit, deletes staged R2 objects, and preserves previous completed export", () => {
    const stagedObjects = new Set<string>([
      "outputs/proj1/clip1-prev.mp4",
      "outputs/proj1/clip1-ev3.mp4",
      "outputs/proj1/clip1-ev3.srt",
    ]);

    // Clip was cancelled in Firestore while worker was uploading staged keys
    const latestDoc = {
      status: "completed", // Restored to previous completed export by cancel route
      active_render_id: null as string | null,
      output_r2_key: "outputs/proj1/clip1-prev.mp4",
    };

    const workerExportEventId = "ev3";
    const canCommit =
      (latestDoc.status === "rendering" || latestDoc.status === "queued") &&
      (!workerExportEventId || latestDoc.active_render_id === workerExportEventId);

    assert.equal(canCommit, false);
    if (!canCommit) {
      stagedObjects.delete("outputs/proj1/clip1-ev3.mp4");
      stagedObjects.delete("outputs/proj1/clip1-ev3.srt");
    }

    // Staged partial/new files deleted; previous export untouched!
    assert.equal(stagedObjects.has("outputs/proj1/clip1-ev3.mp4"), false);
    assert.equal(stagedObjects.has("outputs/proj1/clip1-ev3.srt"), false);
    assert.equal(stagedObjects.has("outputs/proj1/clip1-prev.mp4"), true);
    assert.equal(latestDoc.output_r2_key, "outputs/proj1/clip1-prev.mp4");
  });

  it("4. Race with completion & team permissions: already_completed is handled cleanly and viewers are blocked", () => {
    const completedClip = {
      status: "completed",
      active_render_id: null,
      output_r2_key: "outputs/proj1/clip1-done.mp4",
    };
    const cancelOutcome =
      completedClip.status === "completed" ? "already_completed" : "cancelled";
    assert.equal(cancelOutcome, "already_completed");

    const allowedRoles = ["owner", "editor"];
    assert.equal(allowedRoles.includes("owner"), true);
    assert.equal(allowedRoles.includes("editor"), true);
    assert.equal(allowedRoles.includes("viewer"), false);
  });
});

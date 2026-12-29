import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeClipExportSignature,
  DEFAULT_BRAND_KIT,
  normalizeClipEditData,
} from "../../../packages/shared/dist/index.js";
import {
  computePreviewCaptionStyle,
  getNextVideoRetryDecision,
  isClipExportStale,
  resolveDefaultPlayerMode,
  shouldPreserveStableMediaUrl,
  type StudioClipPlayerInput,
} from "../src/lib/studio-player.js";

const SAMPLE_WORDS = [
  { w: "Hello", s: 10.0, e: 10.4 },
  { w: "world", s: 10.45, e: 10.9 },
  { w: "again", s: 30.0, e: 30.5 },
];

function makeClip(overrides: Partial<StudioClipPlayerInput> = {}): StudioClipPlayerInput {
  const segments = overrides.segments ?? [{ start_sec: 10, end_sec: 20 }];
  const startSec = overrides.start_sec ?? segments[0]!.start_sec;
  const endSec = overrides.end_sec ?? segments[segments.length - 1]!.end_sec;
  const layoutMode = overrides.layout_mode ?? "crop_9_16";
  const editData = normalizeClipEditData({
    raw: overrides.edit_data ?? null,
    startSec,
    endSec,
    segments,
    layoutMode,
    xOffsetRatio: 0.5,
    autoTrack: true,
    captionPreset: overrides.caption_preset ?? "karaoke_lime",
  });

  return {
    id: "clip-1",
    status: "draft",
    start_sec: startSec,
    end_sec: endSec,
    segments,
    layout_mode: layoutMode,
    crop_config: { xOffsetRatio: 0.5, autoTrack: true },
    caption_preset: "karaoke_lime",
    edit_data: editData,
    export_signature: null,
    edited_since_export: false,
    preview_url: null,
    output_url: null,
    ...overrides,
  };
}

describe("Studio Video Player Rules", () => {
  it("opens single unexported clips in live proxy preview", () => {
    const single = makeClip({ status: "draft" });
    assert.equal(isClipExportStale(single, SAMPLE_WORDS), false);
    assert.equal(resolveDefaultPlayerMode(single, SAMPLE_WORDS), "proxy");
  });

  it("opens fresh multi-cut exported clips in rendered mode when signature matches", () => {
    const segments = [
      { start_sec: 10, end_sec: 15 },
      { start_sec: 30, end_sec: 35 },
    ];
    const sig = computeClipExportSignature({
      segments,
      layout_mode: "crop_9_16",
      aspect: "9:16",
      resolution: "4k",
      crop: { x: 0.5, y: 0.5 },
      auto_track: true,
      moving_subject_track: false,
      style_id: "karaoke_lime",
      transitions: [],
      words: SAMPLE_WORDS,
    });
    const base = makeClip({ segments, start_sec: 10, end_sec: 35 });
    const freshExport = makeClip({
      status: "completed",
      start_sec: 10,
      end_sec: 35,
      segments,
      preview_url: "https://r2.example.com/outputs/p1/clip-1.mp4?X-Amz-Signature=abc",
      output_url: "https://r2.example.com/outputs/p1/clip-1.mp4?X-Amz-Signature=abc",
      export_signature: sig,
      edited_since_export: false,
      edit_data: {
        ...base.edit_data!,
        output: { aspect: "9:16", resolution: "4k", layout_mode: "crop_9_16" },
      },
    });

    assert.equal(isClipExportStale(freshExport, SAMPLE_WORDS, "4k"), false);
    assert.equal(resolveDefaultPlayerMode(freshExport, SAMPLE_WORDS, "4k"), "rendered");
  });

  it("marks exported clip stale and defaults to live proxy preview after framing/aspect edit (clip #6 scenario)", () => {
    const base = makeClip({ layout_mode: "fit_blur" });
    const staleClip = makeClip({
      status: "completed",
      layout_mode: "fit_blur",
      edited_since_export: true,
      preview_url: "https://r2.example.com/outputs/p1/clip-6.mp4?X-Amz-Signature=old",
      output_url: "https://r2.example.com/outputs/p1/clip-6.mp4?X-Amz-Signature=old",
      edit_data: {
        ...base.edit_data!,
        output: { aspect: "1:1", resolution: "4k", layout_mode: "fit_blur" },
      },
    });

    assert.equal(isClipExportStale(staleClip, SAMPLE_WORDS, "4k"), true);
    assert.equal(resolveDefaultPlayerMode(staleClip, SAMPLE_WORDS, "4k"), "proxy");
  });

  it("preserves stable R2 URLs across presigned signature rotations so video buffers are not dropped", () => {
    const urlA =
      "https://bucket.r2.cloudflarestorage.com/proxies/proj-1/proxy.mp4?X-Amz-Signature=aaa&X-Amz-Date=20261229T100000Z";
    const urlB =
      "https://bucket.r2.cloudflarestorage.com/proxies/proj-1/proxy.mp4?X-Amz-Signature=bbb&X-Amz-Date=20261229T100500Z";
    const otherClip =
      "https://bucket.r2.cloudflarestorage.com/outputs/proj-1/clip-2.mp4?X-Amz-Signature=bbb";

    assert.equal(shouldPreserveStableMediaUrl(urlA, urlB), true);
    assert.equal(shouldPreserveStableMediaUrl(urlA, otherClip), false);
    assert.equal(shouldPreserveStableMediaUrl(null, urlB), false);
  });

  it("computes export-matched caption preview styles for both outlined (borderStyle=1) and boxed (borderStyle=3) presets", () => {
    const outlined = computePreviewCaptionStyle({
      borderStyle: 1,
      outlineHex: "#000000",
      brandKit: DEFAULT_BRAND_KIT,
      aspect: "9:16",
    });
    assert.ok(outlined.textShadow && outlined.textShadow.includes("#000000"));
    assert.equal(outlined.backgroundColor, undefined);
    assert.ok(outlined.fontFamily.includes("Inter"));
    assert.ok(outlined.bottomPct > 10 && outlined.bottomPct < 30);

    const boxed = computePreviewCaptionStyle({
      borderStyle: 3,
      outlineHex: "#112233",
      brandKit: { ...DEFAULT_BRAND_KIT, marginV: 220 },
      aspect: "1:1",
    });
    assert.equal(boxed.textShadow, undefined);
    assert.equal(boxed.backgroundColor, "rgba(17, 34, 51, 0.88)");
  });

  it("caps video load retries at 3 with exponential backoff so unreachable storage never loops", () => {
    const r0 = getNextVideoRetryDecision(0);
    assert.deepEqual(r0, { shouldRetry: true, nextAttempt: 1, delayMs: 1500 });
    const r1 = getNextVideoRetryDecision(1);
    assert.deepEqual(r1, { shouldRetry: true, nextAttempt: 2, delayMs: 3000 });
    const r2 = getNextVideoRetryDecision(2);
    assert.deepEqual(r2, { shouldRetry: true, nextAttempt: 3, delayMs: 6000 });
    const r3 = getNextVideoRetryDecision(3);
    assert.deepEqual(r3, { shouldRetry: false, nextAttempt: 3, delayMs: 0 });
  });
});

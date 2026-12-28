import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SplitScreenPlan } from "@clipstack/shared";
import { buildRenderFfmpegArgs } from "../src/processors/render.js";

const SAMPLE_PLAN: SplitScreenPlan = {
  version: 1,
  aspect_ratio: "9:16",
  source_width: 1920,
  source_height: 1080,
  duration_sec: 12,
  segments_key: "10.00-16.00|30.00-36.00",
  shots: [
    {
      start_sec: 0,
      end_sec: 4,
      layout: "split",
      top: { x: 0, y: 0.02, w: 0.45, h: 0.71 },
      bottom: { x: 0.55, y: 0.02, w: 0.45, h: 0.71 },
      caption_placement: "seam",
    },
    {
      start_sec: 4,
      end_sec: 8,
      layout: "single",
      single: { x: 0.34, y: 0, w: 0.3164, h: 1 },
      caption_placement: "bottom",
    },
    {
      start_sec: 8,
      end_sec: 12,
      layout: "fit_blur",
      caption_placement: "bottom",
    },
  ],
  computed_at: "2026-12-28T00:00:00.000Z",
};

describe("buildRenderFfmpegArgs Split Screen shot graph", () => {
  it("applies split, single, and fit_blur shots on concatenated video while keeping audio untouched", () => {
    const args = buildRenderFfmpegArgs({
      sourcePath: "/tmp/source.mp4",
      outputPath: "/tmp/out.mp4",
      assPath: "/tmp/captions.ass",
      segments: [
        { start_sec: 10, end_sec: 16 },
        { start_sec: 30, end_sec: 36 },
      ],
      words: [],
      hasAudio: true,
      layoutMode: "split_screen",
      aspectRatio: "9:16",
      resolution: "1080p",
      outW: 1080,
      outH: 1920,
      cropXExpr: "(iw-ow)*0.5",
      cropYExpr: "(ih-oh)*0.5",
      splitScreenPlan: SAMPLE_PLAN,
      sourceWidth: 1920,
      sourceHeight: 1080,
    });

    const fcIdx = args.indexOf("-filter_complex");
    assert.ok(fcIdx >= 0);
    const fc = args[fcIdx + 1]!;

    // Audio is concatenated once before layout switching and mapped directly as [acat]
    assert.ok(fc.includes("concat=n=2:v=1:a=1[vcat][acat_raw]"));
    assert.ok(fc.includes("[vcat]split=3[shs0][shs1][shs2]"));
    assert.ok(fc.includes("trim=start=0.000:end=4.000,setpts=PTS-STARTPTS[sht0]"));
    assert.ok(fc.includes("trim=start=4.000:end=8.000,setpts=PTS-STARTPTS[sht1]"));
    // Last shot omits end= so zero trailing frames are lost
    assert.ok(fc.includes("trim=start=8.000,setpts=PTS-STARTPTS[sht2]"));
    assert.ok(fc.includes("vstack=inputs=2,format=yuv420p[shf0]"));
    assert.ok(fc.includes("boxblur=20:5"));
    assert.ok(fc.includes("[shf0][shf1][shf2]concat=n=3:v=1:a=0[framed]"));
    assert.ok(args.includes("[acat]"));
  });

  it("keeps crop_9_16 filter path completely unchanged", () => {
    const args = buildRenderFfmpegArgs({
      sourcePath: "/tmp/source.mp4",
      outputPath: "/tmp/out.mp4",
      assPath: "/tmp/captions.ass",
      segments: [{ start_sec: 10, end_sec: 20 }],
      words: [],
      hasAudio: true,
      layoutMode: "crop_9_16",
      aspectRatio: "9:16",
      resolution: "1080p",
      outW: 1080,
      outH: 1920,
      cropXExpr: "(iw-ow)*0.4200",
      cropYExpr: "(ih-oh)*0.5000",
      splitScreenPlan: SAMPLE_PLAN,
      sourceWidth: 1920,
      sourceHeight: 1080,
    });

    const fc = args[args.indexOf("-filter_complex") + 1]!;
    assert.ok(fc.includes("x='(iw-ow)*0.4200':y='(ih-oh)*0.5000'"));
    assert.ok(!fc.includes("vstack"));
    assert.ok(!fc.includes("[shs0]"));
  });

  it("falls back cleanly to static left/right split when splitScreenPlan is null (kill-switch mode)", () => {
    const args = buildRenderFfmpegArgs({
      sourcePath: "/tmp/source.mp4",
      outputPath: "/tmp/out.mp4",
      assPath: "/tmp/captions.ass",
      segments: [{ start_sec: 10, end_sec: 20 }],
      words: [],
      hasAudio: true,
      layoutMode: "split_screen",
      aspectRatio: "9:16",
      resolution: "1080p",
      outW: 1080,
      outH: 1920,
      cropXExpr: "(iw-ow)*0.5",
      cropYExpr: "(ih-oh)*0.5",
      splitScreenPlan: null,
      sourceWidth: 1920,
      sourceHeight: 1080,
    });

    const fc = args[args.indexOf("-filter_complex") + 1]!;
    assert.ok(fc.includes("crop=w='floor(iw/2)':h=ih:x=0:y=0"));
    assert.ok(fc.includes("vstack=inputs=2[framed]"));
  });
});

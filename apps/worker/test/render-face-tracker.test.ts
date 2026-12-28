import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  generateAssCaptions,
  generateSrtCaptions,
  type WordToken,
} from "@clipstack/shared";
import {
  appendMovingSubjectSegment,
  buildDynamicCropAxisExpr,
  buildDynamicCropXExpr,
  sampleKeyframesForExpr,
  trackSpeakerInVideo,
} from "../src/face-tracker.js";
import { runFfmpeg, runFfprobe } from "../src/ffmpeg.js";
import { buildRenderFfmpegArgs } from "../src/processors/render.js";

function samplePixelRgb(videoPath: string, atSec: number): [number, number, number] {
  const res = spawnSync(
    "ffmpeg",
    [
      "-v", "error",
      "-ss", atSec.toFixed(3),
      "-i", videoPath,
      "-frames:v", "1",
      "-vf", "crop=20:20:iw/2-10:ih/2-10,scale=1:1",
      "-f", "rawvideo",
      "-pix_fmt", "rgb24",
      "pipe:1",
    ],
    { maxBuffer: 1024 * 1024 },
  );
  assert.equal(res.status, 0, `ffmpeg pixel sample failed: ${res.stderr?.toString()}`);
  assert.ok(res.stdout.length >= 3, "Expected at least 3 RGB bytes");
  return [res.stdout[0]!, res.stdout[1]!, res.stdout[2]!];
}

function getAudioSampleRate(filePath: string): number | null {
  const res = spawnSync(
    "ffprobe",
    [
      "-v", "quiet",
      "-select_streams", "a:0",
      "-show_entries", "stream=sample_rate",
      "-of", "default=noprint_wrappers=1:nokey=1",
      filePath,
    ],
    { encoding: "utf8" },
  );
  const raw = res.stdout.trim();
  return raw ? Number.parseInt(raw, 10) : null;
}

describe("Renderer & Face Tracker Fixes", () => {
  const workDir = path.join(os.tmpdir(), `clipstack-render-test-${Date.now()}`);
  const colorSrc = path.join(workDir, "colors-12s.mp4");
  const noAudioSrc = path.join(workDir, "no-audio-12s.mp4");
  const longSrc = path.join(workDir, "long-60s.mp4");
  const squareSrc = path.join(workDir, "square-2s.mp4");
  const logoPath = path.join(workDir, "logo.png");
  const assPath = path.join(workDir, "captions.ass");

  const words: WordToken[] = [
    // Early segment (0..3s): blue background
    { w: "Early", s: 0.3, e: 0.8 },
    { w: "context", s: 0.9, e: 1.4 },
    { w: "line", s: 1.5, e: 2.1 },
    // Middle segment (4..7s): green background
    { w: "Middle", s: 4.3, e: 4.9 },
    { w: "detail", s: 5.0, e: 5.7 },
    // Late segment (8..11s): red background
    { w: "Late", s: 8.2, e: 8.7 },
    { w: "opening", s: 8.8, e: 9.4 },
    { w: "hook", s: 9.5, e: 10.1 },
  ];

  before(async () => {
    await mkdir(workDir, { recursive: true });

    // 12s color-coded video with audio: 0-4s blue, 4-8s green, 8-12s red
    await runFfmpeg({
      args: [
        "-y",
        "-f", "lavfi", "-i", "color=c=blue:size=1280x720:rate=30:d=4",
        "-f", "lavfi", "-i", "color=c=green:size=1280x720:rate=30:d=4",
        "-f", "lavfi", "-i", "color=c=red:size=1280x720:rate=30:d=4",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=12",
        "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
        "-map", "[v]", "-map", "3:a",
        "-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k",
        colorSrc,
      ],
    });

    // 12s video with NO audio track
    await runFfmpeg({
      args: [
        "-y", "-i", colorSrc, "-an", "-c:v", "copy", noAudioSrc,
      ],
    });

    // 60s video with audio for end-of-source seek benchmark/test
    await runFfmpeg({
      args: [
        "-y",
        "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=60",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=60",
        "-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k",
        longSrc,
      ],
    });

    // 2s 1:1 video (1280x1280) to test speaker tracking aspectRatio guard
    await runFfmpeg({
      args: [
        "-y",
        "-f", "lavfi", "-i", "color=c=gray:size=1280x1280:rate=30:d=2",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        squareSrc,
      ],
    });

    // Small PNG logo
    await runFfmpeg({
      args: [
        "-y", "-f", "lavfi", "-i", "color=c=yellow:size=128x64:d=1",
        "-frames:v", "1", logoPath,
      ],
    });

    // Reordered remix ASS captions: late (8..11s) FIRST, early (0..3s) SECOND
    const ass = generateAssCaptions({
      words,
      clipStartSec: 8,
      clipEndSec: 3,
      segments: [
        { start_sec: 8, end_sec: 11 },
        { start_sec: 0, end_sec: 3 },
      ],
      playResX: 720,
      playResY: 1280,
    });
    await writeFile(assPath, ass, "utf8");
  });

  after(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it("renders single-cut with and without logo at the expected duration and 48kHz audio", async () => {
    const outNoLogo = path.join(workDir, "single-nologo.mp4");
    const outWithLogo = path.join(workDir, "single-logo.mp4");
    const segs = [{ start_sec: 8, end_sec: 11 }];

    const argsNoLogo = buildRenderFfmpegArgs({
      sourcePath: colorSrc,
      outputPath: outNoLogo,
      assPath,
      segments: segs,
      words,
      hasAudio: true,
      layoutMode: "crop_9_16",
      aspectRatio: "9:16",
      resolution: "720p",
      outW: 720,
      outH: 1280,
      cropXExpr: "(iw-ow)*0.5",
      cropYExpr: "(ih-oh)*0.5",
    });
    // -t must appear BEFORE -i sourcePath
    assert.ok(argsNoLogo.indexOf("-t") < argsNoLogo.indexOf("-i"));
    assert.ok(argsNoLogo.join(" ").includes("loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000"));
    await runFfmpeg({ args: argsNoLogo, timeoutMs: 30_000 });

    const p1 = await runFfprobe(outNoLogo);
    assert.ok(Math.abs(p1.durationSec - 3.0) <= 0.25, `Expected ~3.0s, got ${p1.durationSec}s`);
    assert.equal(getAudioSampleRate(outNoLogo), 48000);

    const argsWithLogo = buildRenderFfmpegArgs({
      sourcePath: colorSrc,
      outputPath: outWithLogo,
      assPath,
      logoPath,
      logoOverlay: { position: "top_right", scale: 0.14, opacity: 0.9 },
      segments: segs,
      words,
      hasAudio: true,
      layoutMode: "crop_9_16",
      aspectRatio: "9:16",
      resolution: "720p",
      outW: 720,
      outH: 1280,
      cropXExpr: "(iw-ow)*0.5",
      cropYExpr: "(ih-oh)*0.5",
    });
    assert.ok(argsWithLogo.indexOf("-t") < argsWithLogo.indexOf("-i"));
    await runFfmpeg({ args: argsWithLogo, timeoutMs: 30_000 });

    const p2 = await runFfprobe(outWithLogo);
    assert.ok(Math.abs(p2.durationSec - 3.0) <= 0.25, `Expected ~3.0s with logo, got ${p2.durationSec}s`);
    assert.equal(getAudioSampleRate(outWithLogo), 48000);
  });

  it("renders multi-cut with a later moment first, with and without logo, preserving play order", async () => {
    const segs = [
      { start_sec: 8, end_sec: 11 }, // red first (0..3s in output)
      { start_sec: 0, end_sec: 3 },  // blue second (3..6s in output)
    ];

    for (const withLogo of [false, true]) {
      const outPath = path.join(workDir, withLogo ? "multi-logo.mp4" : "multi-nologo.mp4");
      const args = buildRenderFfmpegArgs({
        sourcePath: colorSrc,
        outputPath: outPath,
        assPath,
        logoPath: withLogo ? logoPath : null,
        logoOverlay: withLogo ? { position: "top_right", scale: 0.14, opacity: 0.9 } : null,
        segments: segs,
        words,
        hasAudio: true,
        layoutMode: "crop_9_16",
        aspectRatio: "9:16",
        resolution: "720p",
        outW: 720,
        outH: 1280,
        cropXExpr: "(iw-ow)*0.5",
        cropYExpr: "(ih-oh)*0.5",
      });
      const joined = args.join(" ");
      assert.ok(!joined.includes("trim="), "Multi-cut must use input seeking, not trim");
      assert.ok(!joined.includes("atrim="), "Multi-cut must use input seeking, not atrim");
      assert.ok(joined.includes("loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000"));
      if (withLogo) {
        assert.ok(joined.includes("[2:v]scale="), "Logo input index must be segments.length (2)");
      }
      await runFfmpeg({ args, timeoutMs: 30_000 });

      const probe = await runFfprobe(outPath);
      assert.ok(Math.abs(probe.durationSec - 6.0) <= 0.3, `Expected ~6.0s, got ${probe.durationSec}s`);
      assert.equal(getAudioSampleRate(outPath), 48000);

      // Verify play order visually: t=0.5s MUST be red (late segment), t=4.5s MUST be blue (early segment)
      const firstRgb = samplePixelRgb(outPath, 0.5);
      const secondRgb = samplePixelRgb(outPath, 4.5);
      assert.ok(firstRgb[0] > 180 && firstRgb[2] < 80, `Expected red at 0.5s, got rgb(${firstRgb})`);
      assert.ok(secondRgb[2] > 180 && secondRgb[0] < 80, `Expected blue at 4.5s, got rgb(${secondRgb})`);
    }
  });

  it("renders cuts near the end of a long source fast and within timeout", async () => {
    const outEnd = path.join(workDir, "long-end-multi.mp4");
    const args = buildRenderFfmpegArgs({
      sourcePath: longSrc,
      outputPath: outEnd,
      assPath,
      logoPath,
      logoOverlay: { position: "top_right", scale: 0.14, opacity: 0.9 },
      segments: [
        { start_sec: 54, end_sec: 57 },
        { start_sec: 48, end_sec: 51 },
      ],
      words: [],
      hasAudio: true,
      layoutMode: "crop_9_16",
      aspectRatio: "9:16",
      resolution: "720p",
      outW: 720,
      outH: 1280,
      cropXExpr: "(iw-ow)*0.5",
      cropYExpr: "(ih-oh)*0.5",
    });

    const t0 = performance.now();
    await runFfmpeg({ args, timeoutMs: 20_000 });
    const elapsedMs = Math.round(performance.now() - t0);
    console.log(`[render-test] AFTER multi-cut near end (54-57s + 48-51s): ${elapsedMs}ms`);

    const probe = await runFfprobe(outEnd);
    assert.ok(Math.abs(probe.durationSec - 6.0) <= 0.3, `Expected ~6.0s, got ${probe.durationSec}s`);
    assert.equal(getAudioSampleRate(outEnd), 48000);
  });

  it("handles a source with no audio track in both single-cut and multi-cut branches", async () => {
    const singleOut = path.join(workDir, "noaudio-single.mp4");
    const multiOut = path.join(workDir, "noaudio-multi.mp4");

    const singleArgs = buildRenderFfmpegArgs({
      sourcePath: noAudioSrc,
      outputPath: singleOut,
      assPath,
      segments: [{ start_sec: 1, end_sec: 4 }],
      words: [],
      hasAudio: false,
      layoutMode: "crop_9_16",
      aspectRatio: "9:16",
      resolution: "720p",
      outW: 720,
      outH: 1280,
      cropXExpr: "(iw-ow)*0.5",
      cropYExpr: "(ih-oh)*0.5",
    });
    await runFfmpeg({ args: singleArgs, timeoutMs: 30_000 });
    const sp = await runFfprobe(singleOut);
    assert.equal(sp.hasVideoStream, true);
    assert.equal(sp.audioCodec, null);
    assert.ok(Math.abs(sp.durationSec - 3.0) <= 0.25);

    const multiArgs = buildRenderFfmpegArgs({
      sourcePath: noAudioSrc,
      outputPath: multiOut,
      assPath,
      segments: [
        { start_sec: 8, end_sec: 11 },
        { start_sec: 0, end_sec: 3 },
      ],
      words: [],
      hasAudio: false,
      layoutMode: "crop_9_16",
      aspectRatio: "9:16",
      resolution: "720p",
      outW: 720,
      outH: 1280,
      cropXExpr: "(iw-ow)*0.5",
      cropYExpr: "(ih-oh)*0.5",
    });
    await runFfmpeg({ args: multiArgs, timeoutMs: 30_000 });
    const mp = await runFfprobe(multiOut);
    assert.equal(mp.hasVideoStream, true);
    assert.equal(mp.audioCodec, null);
    assert.ok(Math.abs(mp.durationSec - 6.0) <= 0.3);
  });

  it("samples >120 keyframes without dropping endpoints, segment boundaries, or late jumps", () => {
    const points: Array<{ t: number; x: number }> = [];
    for (let i = 0; i < 240; i++) {
      points.push({ t: Number((i * 0.25).toFixed(3)), x: 0.2 + (i % 10) * 0.002 });
    }
    // Insert a segment boundary at t=20.0 (5ms apart)
    points.splice(80, 0, { t: 19.995, x: 0.21 }, { t: 20.0, x: 0.85 });
    // Insert a huge jump VERY near the end (index 230+)
    points[230] = { t: points[230]!.t, x: 0.1 };
    points[231] = { t: points[231]!.t, x: 0.95 };
    // Distinctive final value
    points[points.length - 1] = { t: points[points.length - 1]!.t, x: 0.7777 };

    const sampled = sampleKeyframesForExpr(points, (p) => p.x, 120);
    assert.equal(sampled.length, 120);
    assert.equal(sampled[0]!.t, points[0]!.t);
    assert.equal(sampled[sampled.length - 1]!.t, points[points.length - 1]!.t);
    assert.equal(sampled[sampled.length - 1]!.x, 0.7777);
    // Both sides of segment boundary preserved
    assert.ok(sampled.some((p) => p.t === 19.995));
    assert.ok(sampled.some((p) => p.t === 20.0));
    // Late jump preserved
    assert.ok(sampled.some((p) => p.t === points[230]!.t && p.x === 0.1));
    assert.ok(sampled.some((p) => p.t === points[231]!.t && p.x === 0.95));

    const xExpr = buildDynamicCropXExpr(points, 0.5);
    assert.ok(xExpr.includes("0.7777"), "X expression must retain final keyframe value");
    assert.ok(xExpr.includes("0.9500"), "X expression must retain late jump");

    const axisPoints = points.map((p) => ({ t: p.t, v: p.x }));
    const axisExpr = buildDynamicCropAxisExpr(axisPoints, "y", 0.5);
    assert.ok(axisExpr.includes("0.7777"), "Axis expression must retain final keyframe value");
    assert.ok(axisExpr.includes("0.9500"), "Axis expression must retain late jump");
    assert.ok(axisExpr.startsWith("(ih-oh)*("));
  });

  it("inserts a 1ms hold keyframe before each new moving-subject segment so crops do not pan across cuts", () => {
    const all = [
      { t_ms: 0, x: 0.2, y: 0.3 },
      { t_ms: 2833, x: 0.25, y: 0.35 },
    ];
    appendMovingSubjectSegment(
      all,
      [
        { t_ms: 3000, x: 0.85, y: 0.75 },
        { t_ms: 3167, x: 0.86, y: 0.74 },
      ],
      3.0,
    );
    assert.equal(all.length, 5);
    assert.deepEqual(all[2], { t_ms: 2999, x: 0.25, y: 0.35 });
    assert.deepEqual(all[3], { t_ms: 3000, x: 0.85, y: 0.75 });

    const xExpr = buildDynamicCropAxisExpr(
      all.map((f) => ({ t: f.t_ms / 1000, v: f.x })),
      "x",
      0.5,
    );
    // Step hold from 2.999s to 3.000s (no linear ramp across cut)
    assert.ok(
      xExpr.includes("if(lt(t,3.000),") &&
        xExpr.includes("0.2500") &&
        !xExpr.includes("t-2.999"),
      `Expected step hold without linear ramp in ${xExpr}`,
    );

    // Regression: 120 keyframes must stay well below FFmpeg's ~100 expression recursion depth limit
    const dense = Array.from({ length: 120 }, (_, i) => ({
      t: i * 0.5,
      v: (i % 10) / 10,
    }));
    const denseExpr = buildDynamicCropAxisExpr(dense, "x", 0.5);
    let depth = 0;
    let maxDepth = 0;
    for (const ch of denseExpr) {
      if (ch === "(") {
        depth += 1;
        if (depth > maxDepth) maxDepth = depth;
      } else if (ch === ")") {
        depth -= 1;
      }
    }
    assert.ok(
      maxDepth <= 15,
      `Expected balanced expression depth <= 15 for 120 keyframes, got ${maxDepth}`,
    );
  });

  it("honors aspectRatio in trackSpeakerInVideo (1:1 skips 1280x1280, 9:16 tracks it)", async () => {
    const squareTrack = await trackSpeakerInVideo({
      videoPath: squareSrc,
      sourceWidth: 1280,
      sourceHeight: 1280,
      aspectRatio: "1:1",
      fps: 1,
    });
    assert.deepEqual(squareTrack, []);

    const portraitTrackFromSquare = await trackSpeakerInVideo({
      videoPath: squareSrc,
      sourceWidth: 1280,
      sourceHeight: 1280,
      aspectRatio: "9:16",
      fps: 1,
    });
    assert.ok(portraitTrackFromSquare.length > 0, "Expected 9:16 tracking keyframes on 1:1 source");

    // Default aspectRatio stays 9:16 (preview job unchanged)
    const defaultTrack = await trackSpeakerInVideo({
      videoPath: squareSrc,
      sourceWidth: 1280,
      sourceHeight: 1280,
      fps: 1,
    });
    assert.ok(defaultTrack.length > 0);
  });

  it("aligns ASS and SRT captions with playback order on reordered remixes using cumulative durations", () => {
    const reordered = [
      { start_sec: 8, end_sec: 11 }, // duration 3.0s -> playback 0.0..3.0s ("Late opening hook")
      { start_sec: 0, end_sec: 3 },  // duration 3.0s -> playback 3.0..6.0s ("Early context line")
    ];

    const srt = generateSrtCaptions({
      words,
      clipStartSec: 8,
      clipEndSec: 3,
      segments: reordered,
      wordsPerLine: 3,
    });
    const srtBlocks = srt.trim().split(/\r?\n\r?\n/);
    assert.equal(srtBlocks.length, 2);
    assert.ok(srtBlocks[0]!.includes("00:00:00,200 --> 00:00:02,100"));
    assert.ok(srtBlocks[0]!.includes("Late opening hook"));
    assert.ok(srtBlocks[1]!.includes("00:00:03,300 --> 00:00:05,100"));
    assert.ok(srtBlocks[1]!.includes("Early context line"));

    const ass = generateAssCaptions({
      words,
      clipStartSec: 8,
      clipEndSec: 3,
      segments: reordered,
      brandKit: { wordsPerLine: 3 },
      timingOffsetSec: 0,
    });
    const dialogueLines = ass
      .split(/\r?\n/)
      .filter((l) => l.startsWith("Dialogue:"));
    assert.equal(dialogueLines.length, 2);
    assert.ok(dialogueLines[0]!.includes("0:00:00.20,0:00:02.10"));
    assert.ok(dialogueLines[0]!.includes("Late"));
    assert.ok(dialogueLines[1]!.includes("0:00:03.30,0:00:05.10"));
    assert.ok(dialogueLines[1]!.includes("Early"));
  });
});

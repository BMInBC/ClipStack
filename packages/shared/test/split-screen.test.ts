import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  findShotAtClipTime,
  generateAssCaptions,
  getSplitScreenSegmentsKey,
  isSplitScreenPlanFresh,
  planSplitScreenShots,
  rectNormToPixelCrop,
  type SplitScreenFaceNorm,
  type SplitScreenSample,
} from "../src/index.js";

function makeFace(x1: number, y1: number, x2: number, y2: number, prob = 0.95): SplitScreenFaceNorm {
  return {
    x1,
    y1,
    x2,
    y2,
    prob,
    cx: (x1 + x2) / 2,
    cy: (y1 + y2) / 2,
    area: (x2 - x1) * (y2 - y1),
  };
}

const LEFT_FACE = makeFace(0.14, 0.2, 0.3, 0.5);
const RIGHT_FACE = makeFace(0.7, 0.2, 0.86, 0.5);
const CENTER_FACE = makeFace(0.42, 0.2, 0.58, 0.5);
const LOW_FACE = makeFace(0.42, 0.55, 0.58, 0.85);

describe("Split Screen shot planner", () => {
  it("positions top/bottom panels around separated faces without slicing either face", () => {
    const samples: SplitScreenSample[] = [];
    for (let i = 0; i < 12; i++) {
      // slight natural head jitter across the shot
      const j = (i % 2 === 0 ? 1 : -1) * 0.005;
      samples.push({
        t: i * 0.5,
        faces: [
          makeFace(LEFT_FACE.x1 + j, LEFT_FACE.y1, LEFT_FACE.x2 + j, LEFT_FACE.y2),
          makeFace(RIGHT_FACE.x1 - j, RIGHT_FACE.y1, RIGHT_FACE.x2 - j, RIGHT_FACE.y2),
        ],
      });
    }

    const plan = planSplitScreenShots({
      samples,
      durationSec: 6,
      sourceWidth: 1920,
      sourceHeight: 1080,
      aspectRatio: "9:16",
      segmentsKey: "0.00-6.00",
      holdSec: 1.5,
      sampleDtSec: 0.5,
      computedAt: "2026-12-28T00:00:00.000Z",
    });

    assert.equal(plan.shots.length, 1);
    const shot = plan.shots[0]!;
    assert.equal(shot.layout, "split");
    assert.equal(shot.caption_placement, "seam");
    assert.ok(shot.top && shot.bottom);

    // Top panel contains left face and excludes right face completely
    assert.ok(shot.top.x <= LEFT_FACE.x1);
    assert.ok(shot.top.x + shot.top.w >= LEFT_FACE.x2);
    assert.ok(shot.top.x + shot.top.w <= RIGHT_FACE.x1);
    assert.ok(shot.top.y <= LEFT_FACE.y1);
    assert.ok(shot.top.y + shot.top.h >= LEFT_FACE.y2);

    // Bottom panel contains right face and excludes left face completely
    assert.ok(shot.bottom.x <= RIGHT_FACE.x1);
    assert.ok(shot.bottom.x + shot.bottom.w >= RIGHT_FACE.x2);
    assert.ok(shot.bottom.x >= LEFT_FACE.x2);
    assert.ok(shot.bottom.y <= RIGHT_FACE.y1);
    assert.ok(shot.bottom.y + shot.bottom.h >= RIGHT_FACE.y2);
  });

  it("ignores single and brief missed detections (< 1.5s hold) without switching layouts", () => {
    const samples: SplitScreenSample[] = [];
    for (let i = 0; i < 16; i++) {
      // Drop both faces at t=2.0s (single miss) and t=5.0s..5.5s (1.0s miss < 1.5s hold)
      const isMiss = i === 4 || i === 10 || i === 11;
      samples.push({
        t: i * 0.5,
        faces: isMiss ? [] : [LEFT_FACE, RIGHT_FACE],
      });
    }

    const plan = planSplitScreenShots({
      samples,
      durationSec: 8,
      sourceWidth: 1920,
      sourceHeight: 1080,
      aspectRatio: "9:16",
      segmentsKey: "0.00-8.00",
      holdSec: 1.5,
      sampleDtSec: 0.5,
    });

    assert.equal(plan.shots.length, 1);
    assert.equal(plan.shots[0]!.layout, "split");
  });

  it("switches to single crop after a camera cut holds one face for >= 1.5s, snapping to the cut", () => {
    const samples: SplitScreenSample[] = [];
    for (let i = 0; i < 20; i++) {
      const t = i * 0.5;
      if (t < 4.0) {
        samples.push({ t, faces: [LEFT_FACE, RIGHT_FACE] });
      } else {
        samples.push({
          t,
          faces: [CENTER_FACE],
          ...(t === 4.0 ? { sceneCut: true } : {}),
        });
      }
    }

    const plan = planSplitScreenShots({
      samples,
      durationSec: 10,
      sourceWidth: 1920,
      sourceHeight: 1080,
      aspectRatio: "9:16",
      segmentsKey: "0.00-10.00",
      holdSec: 1.5,
      sampleDtSec: 0.5,
    });

    assert.equal(plan.shots.length, 2);
    assert.equal(plan.shots[0]!.layout, "split");
    assert.equal(plan.shots[0]!.end_sec, 4);
    assert.equal(plan.shots[1]!.layout, "single");
    assert.equal(plan.shots[1]!.start_sec, 4);
    assert.equal(plan.shots[1]!.caption_placement, "bottom");
    assert.ok(plan.shots[1]!.single);
    assert.ok(plan.shots[1]!.single.x <= CENTER_FACE.x1);
    assert.ok(plan.shots[1]!.single.x + plan.shots[1]!.single.w >= CENTER_FACE.x2);
  });

  it("falls back to fit_blur when two faces are too close to crop separately", () => {
    const closeLeft = makeFace(0.38, 0.2, 0.5, 0.5);
    const closeRight = makeFace(0.51, 0.2, 0.63, 0.5); // gap = 0.01 < 0.04
    const samples: SplitScreenSample[] = Array.from({ length: 10 }, (_, i) => ({
      t: i * 0.5,
      faces: [closeLeft, closeRight],
    }));

    const plan = planSplitScreenShots({
      samples,
      durationSec: 5,
      sourceWidth: 1920,
      sourceHeight: 1080,
      aspectRatio: "9:16",
      segmentsKey: "0.00-5.00",
      holdSec: 1.5,
      sampleDtSec: 0.5,
    });

    assert.equal(plan.shots.length, 1);
    assert.equal(plan.shots[0]!.layout, "fit_blur");
    assert.equal(plan.shots[0]!.reason, "faces_too_close");
    assert.equal(plan.shots[0]!.caption_placement, "bottom");
  });

  it("falls back to fit_blur when no faces are detected", () => {
    const samples: SplitScreenSample[] = Array.from({ length: 8 }, (_, i) => ({
      t: i * 0.5,
      faces: [],
    }));

    const plan = planSplitScreenShots({
      samples,
      durationSec: 4,
      sourceWidth: 1920,
      sourceHeight: 1080,
      aspectRatio: "9:16",
      segmentsKey: "0.00-4.00",
      holdSec: 1.5,
      sampleDtSec: 0.5,
    });

    assert.equal(plan.shots.length, 1);
    assert.equal(plan.shots[0]!.layout, "fit_blur");
    assert.equal(plan.shots[0]!.reason, "no_face");
  });

  it("ignores tiny background faces when determining layout", () => {
    const tinyBg = makeFace(0.82, 0.12, 0.87, 0.19); // area = 0.0035 < 0.006
    const samples: SplitScreenSample[] = Array.from({ length: 8 }, (_, i) => ({
      t: i * 0.5,
      faces: [CENTER_FACE, tinyBg],
    }));

    const plan = planSplitScreenShots({
      samples,
      durationSec: 4,
      sourceWidth: 1920,
      sourceHeight: 1080,
      aspectRatio: "9:16",
      segmentsKey: "0.00-4.00",
      holdSec: 1.5,
      sampleDtSec: 0.5,
    });

    assert.equal(plan.shots.length, 1);
    assert.equal(plan.shots[0]!.layout, "single");
  });

  it("places captions at top when a single face sits low in the frame", () => {
    const samples: SplitScreenSample[] = Array.from({ length: 8 }, (_, i) => ({
      t: i * 0.5,
      faces: [LOW_FACE],
    }));

    const plan = planSplitScreenShots({
      samples,
      durationSec: 4,
      sourceWidth: 1920,
      sourceHeight: 1080,
      aspectRatio: "9:16",
      segmentsKey: "0.00-4.00",
      holdSec: 1.5,
      sampleDtSec: 0.5,
    });

    assert.equal(plan.shots[0]!.layout, "single");
    assert.equal(plan.shots[0]!.caption_placement, "top");
  });

  it("returns safe even pixel crops and validates freshness keys", () => {
    const px = rectNormToPixelCrop({ x: 0.123, y: 0.055, w: 0.451, h: 0.777 }, 1920, 1080);
    assert.equal(px.x % 2, 0);
    assert.equal(px.y % 2, 0);
    assert.equal(px.w % 2, 0);
    assert.equal(px.h % 2, 0);
    assert.ok(px.x + px.w <= 1920);
    assert.ok(px.y + px.h <= 1080);

    const segs = [{ start_sec: 10, end_sec: 20 }];
    const key = getSplitScreenSegmentsKey(segs);
    const plan = planSplitScreenShots({
      samples: [{ t: 0, faces: [LEFT_FACE, RIGHT_FACE] }],
      durationSec: 10,
      sourceWidth: 1920,
      sourceHeight: 1080,
      aspectRatio: "9:16",
      segmentsKey: key,
    });
    assert.equal(isSplitScreenPlanFresh(plan, "9:16", segs), true);
    assert.equal(isSplitScreenPlanFresh(plan, "1:1", segs), false);
    assert.equal(isSplitScreenPlanFresh(plan, "9:16", [{ start_sec: 11, end_sec: 20 }]), false);
    assert.equal(findShotAtClipTime(plan, 5)?.layout, "split");
  });

  it("assigns ASS caption styles per shot without shifting word timing", () => {
    const words = [
      { w: "First", s: 0.5, e: 1.0 },
      { w: "shot", s: 1.0, e: 1.5 },
      { w: "Second", s: 4.5, e: 5.0 },
      { w: "shot", s: 5.0, e: 5.5 },
      { w: "Third", s: 8.5, e: 9.0 },
      { w: "shot", s: 9.0, e: 9.5 },
    ];
    const assWithout = generateAssCaptions({
      words,
      clipStartSec: 0,
      clipEndSec: 10,
      brandKit: { wordsPerLine: 2 },
    });
    assert.ok(!assWithout.includes("Style: CenterSeam"));
    assert.ok(!assWithout.includes("Style: TopSafe"));

    const assWith = generateAssCaptions({
      words,
      clipStartSec: 0,
      clipEndSec: 10,
      brandKit: { wordsPerLine: 2 },
      splitScreenShots: [
        { start_sec: 0, end_sec: 4, layout: "split", caption_placement: "seam" },
        { start_sec: 4, end_sec: 8, layout: "single", caption_placement: "top" },
        { start_sec: 8, end_sec: 10, layout: "fit_blur", caption_placement: "bottom" },
      ],
    });
    assert.ok(assWith.includes("Style: CenterSeam,"));
    assert.ok(assWith.includes("Style: TopSafe,"));
    assert.ok(assWith.includes("0:00:00.50,0:00:01.50,CenterSeam,"));
    assert.ok(assWith.includes("0:00:04.50,0:00:05.50,TopSafe,"));
    assert.ok(assWith.includes("0:00:08.50,0:00:09.50,Default,"));
  });
});

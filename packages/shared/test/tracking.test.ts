import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  interpolateTrackX,
  solveOfflineAxisTrack,
  solveOfflineSpeakerTrack,
  type SpeakerTrackingFrame,
  type TrackingFaceObservation,
} from "../src/index.js";

function face(cx: number, mouthMotion = 0, area = 0.08): TrackingFaceObservation {
  return { cx, cy: 0.4, area, prob: 0.95, mouthMotion };
}

describe("Offline Speaker Track solver", () => {
  it("ignores small head movements inside deadzone while following real movement smoothly with lookahead", () => {
    const frames: SpeakerTrackingFrame[] = [];
    // t=0..2s: slight head jitter around cx=0.30
    for (let i = 0; i < 8; i++) {
      const jitter = (i % 2 === 0 ? 1 : -1) * 0.008;
      frames.push({ t: i * 0.25, faces: [face(0.3 + jitter, 5)] });
    }
    // t=2..4s: speaker shifts noticeably to cx=0.45
    for (let i = 8; i < 16; i++) {
      frames.push({ t: i * 0.25, faces: [face(0.45, 5)] });
    }

    const track = solveOfflineSpeakerTrack({
      frames,
      sourceAspect: 16 / 9,
      targetAspect: 9 / 16,
      dtSec: 0.25,
    });

    const firstX = track[0]!.x;
    // Small jitter during first 1.5s stays locked on firstX
    const jitterSamples = track.filter((k) => k.t <= 1.25);
    assert.ok(jitterSamples.every((k) => Math.abs(k.x - firstX) < 0.001));

    // Real shift reaches target cleanly and anticipates slightly via lookahead
    const atShift = interpolateTrackX(track, 2.0, firstX);
    const settled = interpolateTrackX(track, 3.5, firstX);
    assert.ok(atShift > firstX + 0.02, "lookahead should start moving by the shift");
    assert.ok(settled > firstX + 0.15, "settled position should follow real move");
  });

  it("jumps instantaneously via 4ms hold keyframe on speaker switch and camera cut", () => {
    const frames: SpeakerTrackingFrame[] = [];
    for (let i = 0; i < 10; i++) {
      frames.push({
        t: i * 0.25,
        faces: [face(0.25, 10), face(0.75, 0)],
      });
    }
    // Hard camera cut to right person
    for (let i = 10; i < 18; i++) {
      frames.push({
        t: i * 0.25,
        faces: [face(0.75, 10)],
        ...(i === 10 ? { sceneCut: true } : {}),
      });
    }

    const track = solveOfflineSpeakerTrack({
      frames,
      sourceAspect: 16 / 9,
      targetAspect: 9 / 16,
      dtSec: 0.25,
    });

    const beforeCut = interpolateTrackX(track, 2.49, 0.5);
    const afterCut = interpolateTrackX(track, 2.5, 0.5);
    assert.ok(beforeCut < 0.2, `expected left crop before cut, got ${beforeCut}`);
    assert.ok(afterCut > 0.8, `expected right crop right at cut, got ${afterCut}`);
  });

  it("does not switch speaker on a single detection or short 'mm-hmm' (< 0.9s)", () => {
    const frames: SpeakerTrackingFrame[] = [];
    for (let i = 0; i < 20; i++) {
      // Right speaker gives a brief 0.5s "mm-hmm" at i=8,9 (2 frames @ 0.25s)
      const rightSpeaking = i === 8 || i === 9;
      // Left speaker drops for 1 frame at i=14
      const leftMissing = i === 14;
      frames.push({
        t: i * 0.25,
        faces: leftMissing
          ? [face(0.75, 0)]
          : [face(0.25, rightSpeaking ? 0 : 12), face(0.75, rightSpeaking ? 20 : 0)],
      });
    }

    const track = solveOfflineSpeakerTrack({
      frames,
      sourceAspect: 16 / 9,
      targetAspect: 9 / 16,
      dtSec: 0.25,
      challengerHoldSec: 0.9,
      missingSwitchHoldSec: 0.8,
    });

    // Crop should remain strictly on the left speaker the entire clip
    assert.ok(track.every((k) => k.x < 0.25));
  });

  it("switches when a new speaker genuinely takes over for >= 0.9s", () => {
    const frames: SpeakerTrackingFrame[] = [];
    for (let i = 0; i < 16; i++) {
      const rightSpeaking = i >= 6;
      frames.push({
        t: i * 0.25,
        faces: [face(0.25, rightSpeaking ? 0 : 12), face(0.75, rightSpeaking ? 20 : 0)],
      });
    }

    const track = solveOfflineSpeakerTrack({
      frames,
      sourceAspect: 16 / 9,
      targetAspect: 9 / 16,
      dtSec: 0.25,
      challengerHoldSec: 0.9,
    });

    assert.ok(interpolateTrackX(track, 0.5, 0.5) < 0.2);
    assert.ok(interpolateTrackX(track, 3.5, 0.5) > 0.8);
  });

  it("holds the last face position indefinitely when no face is detected (never drifts to center)", () => {
    const frames: SpeakerTrackingFrame[] = [];
    for (let i = 0; i < 6; i++) {
      frames.push({ t: i * 0.25, faces: [face(0.2, 8)] });
    }
    // 6 full seconds with zero faces detected (previously drifted back to 0.5 after 3s)
    for (let i = 6; i < 30; i++) {
      frames.push({ t: i * 0.25, faces: [] });
    }

    const track = solveOfflineSpeakerTrack({
      frames,
      sourceAspect: 16 / 9,
      targetAspect: 9 / 16,
      dtSec: 0.25,
    });

    const initialX = track[0]!.x;
    assert.ok(initialX < 0.15);
    assert.ok(track.every((k) => Math.abs(k.x - initialX) < 0.002));
  });

  it("applies step-hold cuts cleanly in solveOfflineAxisTrack for Moving Subject", () => {
    const result = solveOfflineAxisTrack({
      samples: [
        { t: 0, x: 0.2, y: 0.5 },
        { t: 0.25, x: 0.205, y: 0.5 },
        { t: 0.5, x: 0.2, y: 0.5 },
        { t: 0.75, x: 0.8, y: 0.4, hardCut: true },
        { t: 1.0, x: 0.8, y: 0.4 },
      ],
    });
    const before = result.find((p) => p.t === 0.746);
    const at = result.find((p) => p.t === 0.75);
    assert.ok(before && Math.abs(before.x - 0.2) < 0.01);
    assert.ok(at && Math.abs(at.x - 0.8) < 0.01);
  });
});

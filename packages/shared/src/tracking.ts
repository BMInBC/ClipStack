import type { CropKeyframe } from "./types.js";

export interface TrackingFaceObservation {
  cx: number;
  cy: number;
  area: number;
  prob: number;
  /** Mouth-region motion energy (0 when unavailable). */
  mouthMotion: number;
}

export interface SpeakerTrackingFrame {
  /** Frame timestamp in seconds. */
  t: number;
  faces: TrackingFaceObservation[];
  /** True when a hard camera/scene cut occurred on this frame. */
  sceneCut?: boolean;
}

export interface OfflineSpeakerTrackOptions {
  frames: SpeakerTrackingFrame[];
  sourceAspect: number;
  targetAspect: number;
  /** Sample interval in seconds (inferred if omitted). */
  dtSec?: number;
  /** Minimum time a challenger must continuously outscore the active speaker before switching (default 0.9s). */
  challengerHoldSec?: number;
  /** Score multiplier required for a challenger to beat the active speaker (default 1.45x). */
  challengerScoreRatio?: number;
  /** Time to hold the last active speaker when their face briefly drops before allowing a fallback switch (default 0.8s). */
  missingSwitchHoldSec?: number;
  /** Deadzone in normalized crop slack [0..1] to ignore small head movements (default 0.045). */
  deadzone?: number;
  /** Jump threshold in normalized crop slack [0..1] to snap cleanly instead of panning (default 0.22). */
  snapThreshold?: number;
  /** Zero-phase Gaussian smoothing sigma in seconds (looks ahead AND behind, default 0.14s). */
  smoothSigmaSec?: number;
}

export interface OfflineAxisSample {
  t: number;
  x: number;
  y?: number;
  /** Set true on camera cuts or confirmed speaker switches to force a hard step jump. */
  hardCut?: boolean;
}

export interface OfflineAxisTrackResult {
  t: number;
  x: number;
  y: number;
}

function clamp01(val: number): number {
  if (!Number.isFinite(val)) return 0.5;
  return Math.min(1, Math.max(0, val));
}

function round4(val: number): number {
  return Number(clamp01(val).toFixed(4));
}

function round3(val: number): number {
  return Number(Math.max(0, val).toFixed(3));
}

export function faceCenterToCropRatioShared(
  faceCenterX: number,
  sourceAspect: number,
  targetAspect = 9 / 16,
): number {
  const cropWidthRatio = Math.min(1, targetAspect / Math.max(0.1, sourceAspect));
  if (cropWidthRatio >= 0.995) return 0.5;
  return clamp01((faceCenterX - cropWidthRatio / 2) / (1 - cropWidthRatio));
}

function inferDt(times: number[], fallback = 0.25): number {
  if (times.length < 2) return fallback;
  const diffs: number[] = [];
  for (let i = 1; i < times.length; i++) {
    const d = times[i]! - times[i - 1]!;
    if (d > 0.005 && d < 10) diffs.push(d);
  }
  if (diffs.length === 0) return fallback;
  diffs.sort((a, b) => a - b);
  return diffs[Math.floor(diffs.length / 2)]!;
}

/**
 * Zero-phase (non-causal) Gaussian smoothing across a single continuous shot.
 * Looks both backward AND forward so offline crop tracks anticipate real
 * movement instead of trailing behind.
 */
function smoothShotZeroPhase(
  values: number[],
  times: number[],
  sigmaSec: number,
): number[] {
  const n = values.length;
  if (n <= 2 || sigmaSec <= 0.005) return [...values];
  const twoSigmaSq = 2 * sigmaSec * sigmaSec;
  const maxWindowSec = sigmaSec * 2.5;
  const out = new Array<number>(n);

  for (let i = 0; i < n; i++) {
    const ti = times[i]!;
    let wSum = 0;
    let vSum = 0;
    for (let j = i; j >= 0; j--) {
      const dt = ti - times[j]!;
      if (dt > maxWindowSec) break;
      const w = Math.exp(-(dt * dt) / twoSigmaSq);
      wSum += w;
      vSum += w * values[j]!;
    }
    for (let j = i + 1; j < n; j++) {
      const dt = times[j]! - ti;
      if (dt > maxWindowSec) break;
      const w = Math.exp(-(dt * dt) / twoSigmaSq);
      wSum += w;
      vSum += w * values[j]!;
    }
    out[i] = wSum > 0 ? vSum / wSum : values[i]!;
  }
  return out;
}

/**
 * Applies a deadzone anchor inside a single continuous shot:
 * - Ignores small head movements inside `deadzone` so the frame stays calm.
 * - Moves swiftly and smoothly (using zero-phase lookahead values) once real movement occurs.
 * - Jumps straight to target when displacement exceeds `snapThreshold`.
 */
function applyDeadzoneInShot(
  smoothed: number[],
  deadzone: number,
  snapThreshold: number,
): number[] {
  if (smoothed.length === 0) return [];
  const out = new Array<number>(smoothed.length);
  let anchor = smoothed[0]!;
  let moving = false;
  out[0] = anchor;

  for (let i = 1; i < smoothed.length; i++) {
    const val = smoothed[i]!;
    const dist = Math.abs(val - anchor);

    if (dist >= snapThreshold) {
      anchor = val;
      moving = false;
      out[i] = anchor;
      continue;
    }

    if (!moving) {
      if (dist >= deadzone) {
        moving = true;
        anchor = val;
        out[i] = anchor;
      } else {
        out[i] = anchor;
      }
    } else {
      // Follow smoothly while movement continues; settle once velocity slows
      const step = Math.abs(val - out[i - 1]!);
      anchor = val;
      out[i] = anchor;
      if (step < deadzone * 0.25) {
        moving = false;
      }
    }
  }
  return out;
}

/**
 * Emits keyframes with explicit 4ms step-hold pairs before every hard cut/jump
 * so both FFmpeg crop expressions and `interpolateTrackX` snap cleanly instead
 * of panning slowly across speaker switches or camera cuts.
 */
export function buildStepAwareCropKeyframes(
  samples: Array<{ t: number; x: number; hardCut?: boolean }>,
  snapThreshold = 0.22,
): CropKeyframe[] {
  if (samples.length === 0) return [];
  const out: CropKeyframe[] = [
    { t: round3(samples[0]!.t), x: round4(samples[0]!.x) },
  ];

  for (let i = 1; i < samples.length; i++) {
    const prev = out[out.length - 1]!;
    const curr = samples[i]!;
    const t = round3(curr.t);
    const x = round4(curr.x);
    const dx = Math.abs(x - prev.x);

    const shouldSnap = Boolean(curr.hardCut) || dx >= snapThreshold;
    if (shouldSnap && dx >= 0.004 && t - prev.t > 0.008) {
      const holdT = round3(t - 0.004);
      if (holdT > prev.t) {
        out.push({ t: holdT, x: prev.x });
      }
    }
    out.push({ t, x });
  }

  return out;
}

/**
 * Full 2-pass offline Speaker Track solver:
 * 1. Selects active speaker with challenger hysteresis (ignores single detections & short "mm-hmm")
 *    and holds the last position forever when no face is found.
 * 2. Splits at camera cuts and confirmed speaker switches, applies zero-phase lookahead
 *    smoothing + deadzone inside each shot, and inserts crisp step-hold keyframes at cuts.
 */
export function solveOfflineSpeakerTrack(
  opts: OfflineSpeakerTrackOptions,
): CropKeyframe[] {
  const {
    frames,
    sourceAspect,
    targetAspect,
    challengerHoldSec = 0.9,
    challengerScoreRatio = 1.45,
    missingSwitchHoldSec = 0.8,
    deadzone = 0.045,
    snapThreshold = 0.22,
    smoothSigmaSec = 0.14,
  } = opts;

  if (!Array.isArray(frames) || frames.length === 0) return [];

  const dt = opts.dtSec ?? inferDt(frames.map((f) => f.t), 0.25);
  const energyDecay = Math.exp(-dt / 0.25);

  let faceMemory: Array<{ cx: number; energy: number }> = [];
  let activeSpeakerCx: number | null = null;
  let lastValidCx = 0.5;
  let activeMissingSec = 0;

  let challengerCx: number | null = null;
  let challengerStartSec: number | null = null;

  // Pass 1: choose target crop X + mark hard cuts/speaker switches
  const chosen: Array<{ t: number; x: number; hardCut: boolean }> = [];

  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i]!;
    const isSceneCut = i > 0 && Boolean(frame.sceneCut);

    if (frame.faces.length === 0) {
      // Rule 5: If no face is found, hold the last position indefinitely (never drift to center).
      activeMissingSec += dt;
      challengerCx = null;
      challengerStartSec = null;
      chosen.push({
        t: frame.t,
        x: faceCenterToCropRatioShared(lastValidCx, sourceAspect, targetAspect),
        hardCut: false,
      });
      continue;
    }

    const maxArea = Math.max(...frame.faces.map((f) => f.area), 1e-4);
    const nextMemory: Array<{ cx: number; energy: number }> = [];
    const scored = frame.faces.map((face) => {
      const prior = faceMemory.find((m) => Math.abs(m.cx - face.cx) < 0.14);
      const smoothedEnergy = prior
        ? (1 - energyDecay) * face.mouthMotion + energyDecay * prior.energy
        : face.mouthMotion;
      nextMemory.push({ cx: face.cx, energy: smoothedEnergy });
      const relArea = face.area / maxArea;
      const score = (smoothedEnergy + 1.5) * (0.55 + 0.45 * relArea);
      return { face, score, energy: smoothedEnergy };
    });
    faceMemory = nextMemory;
    scored.sort((a, b) => b.score - a.score);
    const top = scored[0]!;

    let chosenFace = top.face;
    let hardCut = isSceneCut;

    if (activeSpeakerCx === null || isSceneCut) {
      chosenFace = top.face;
      activeSpeakerCx = top.face.cx;
      activeMissingSec = 0;
      challengerCx = null;
      challengerStartSec = null;
    } else if (scored.length === 1) {
      const matchesActive = Math.abs(top.face.cx - activeSpeakerCx) < 0.18;
      if (matchesActive) {
        chosenFace = top.face;
        activeSpeakerCx = top.face.cx;
        activeMissingSec = 0;
        challengerCx = null;
        challengerStartSec = null;
      } else {
        // Hold last speaker briefly so a 1-frame drop in a 2-shot never jumps to the listener
        activeMissingSec += dt;
        if (activeMissingSec + 1e-4 >= missingSwitchHoldSec) {
          chosenFace = top.face;
          activeSpeakerCx = top.face.cx;
          activeMissingSec = 0;
          hardCut = true;
          challengerCx = null;
          challengerStartSec = null;
        } else {
          chosen.push({
            t: frame.t,
            x: faceCenterToCropRatioShared(lastValidCx, sourceAspect, targetAspect),
            hardCut: false,
          });
          continue;
        }
      }
    } else {
      const currentMatch = scored.find(
        (s) => Math.abs(s.face.cx - activeSpeakerCx!) < 0.16,
      );

      if (!currentMatch) {
        // Active speaker briefly vanished in a multi-face frame: hold briefly before jumping
        activeMissingSec += dt;
        if (activeMissingSec + 1e-4 >= missingSwitchHoldSec) {
          chosenFace = top.face;
          activeSpeakerCx = top.face.cx;
          activeMissingSec = 0;
          hardCut = true;
          challengerCx = null;
          challengerStartSec = null;
        } else {
          chosen.push({
            t: frame.t,
            x: faceCenterToCropRatioShared(lastValidCx, sourceAspect, targetAspect),
            hardCut: false,
          });
          continue;
        }
      } else {
        activeMissingSec = 0;
        const isChallengerStrong =
          top.face !== currentMatch.face &&
          top.score >= currentMatch.score * challengerScoreRatio;

        if (isChallengerStrong) {
          if (
            challengerCx === null ||
            Math.abs(challengerCx - top.face.cx) >= 0.16
          ) {
            challengerCx = top.face.cx;
            challengerStartSec = frame.t;
          }
          const heldSec = frame.t - challengerStartSec! + dt;
          if (heldSec + 1e-4 >= challengerHoldSec) {
            // Challenger held continuously — jump straight to new speaker!
            chosenFace = top.face;
            activeSpeakerCx = top.face.cx;
            challengerCx = null;
            challengerStartSec = null;
            hardCut = true;
          } else {
            // Stay on current speaker through brief glitches or short "mm-hmm"
            chosenFace = currentMatch.face;
            activeSpeakerCx = currentMatch.face.cx;
          }
        } else {
          challengerCx = null;
          challengerStartSec = null;
          chosenFace = currentMatch.face;
          activeSpeakerCx = currentMatch.face.cx;
        }
      }
    }

    lastValidCx = chosenFace.cx;
    chosen.push({
      t: frame.t,
      x: faceCenterToCropRatioShared(chosenFace.cx, sourceAspect, targetAspect),
      hardCut,
    });
  }

  // Pass 2: split into continuous shots and apply zero-phase lookahead + deadzone per shot
  const processed: Array<{ t: number; x: number; hardCut?: boolean }> = [];
  let shotStart = 0;

  while (shotStart < chosen.length) {
    let shotEnd = shotStart + 1;
    while (shotEnd < chosen.length && !chosen[shotEnd]!.hardCut) {
      shotEnd += 1;
    }

    const slice = chosen.slice(shotStart, shotEnd);
    const times = slice.map((s) => s.t);
    const rawVals = slice.map((s) => s.x);
    const smoothed = smoothShotZeroPhase(rawVals, times, smoothSigmaSec);
    const stabilized = applyDeadzoneInShot(smoothed, deadzone, snapThreshold);

    for (let k = 0; k < slice.length; k++) {
      processed.push({
        t: slice[k]!.t,
        x: stabilized[k]!,
        ...(k === 0 && slice[k]!.hardCut ? { hardCut: true } : {}),
      });
    }

    shotStart = shotEnd;
  }

  return buildStepAwareCropKeyframes(processed, snapThreshold);
}

/**
 * Offline zero-phase lookahead smoothing + deadzone + crisp cut holds
 * for 2-axis (X/Y) Moving Subject tracking.
 */
export function solveOfflineAxisTrack(opts: {
  samples: OfflineAxisSample[];
  deadzone?: number;
  snapThreshold?: number;
  smoothSigmaSec?: number;
}): OfflineAxisTrackResult[] {
  const {
    samples,
    deadzone = 0.04,
    snapThreshold = 0.22,
    smoothSigmaSec = 0.12,
  } = opts;
  if (samples.length === 0) return [];

  const out: OfflineAxisTrackResult[] = [];
  let shotStart = 0;

  while (shotStart < samples.length) {
    let shotEnd = shotStart + 1;
    while (shotEnd < samples.length && !samples[shotEnd]!.hardCut) {
      shotEnd += 1;
    }
    const slice = samples.slice(shotStart, shotEnd);
    const times = slice.map((s) => s.t);
    const xs = applyDeadzoneInShot(
      smoothShotZeroPhase(slice.map((s) => s.x), times, smoothSigmaSec),
      deadzone,
      snapThreshold,
    );
    const ys = applyDeadzoneInShot(
      smoothShotZeroPhase(slice.map((s) => s.y ?? 0.5), times, smoothSigmaSec),
      deadzone,
      snapThreshold,
    );

    for (let k = 0; k < slice.length; k++) {
      const t = round3(slice[k]!.t);
      const x = round4(xs[k]!);
      const y = round4(ys[k]!);
      const prev = out[out.length - 1];
      if (prev) {
        const shouldSnap =
          (k === 0 && Boolean(slice[k]!.hardCut)) ||
          Math.abs(x - prev.x) >= snapThreshold ||
          Math.abs(y - prev.y) >= snapThreshold;
        if (
          shouldSnap &&
          (Math.abs(x - prev.x) >= 0.004 || Math.abs(y - prev.y) >= 0.004) &&
          t - prev.t > 0.008
        ) {
          const holdT = round3(t - 0.004);
          if (holdT > prev.t) {
            out.push({ t: holdT, x: prev.x, y: prev.y });
          }
        }
      }
      out.push({ t, x, y });
    }

    shotStart = shotEnd;
  }

  return out;
}

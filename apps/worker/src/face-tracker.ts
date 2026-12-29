import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ort from "onnxruntime-node";
import {
  type AspectRatio,
  type ClipSegment,
  type CropKeyframe,
  getSegmentsTotalDuration,
  getSplitScreenSegmentsKey,
  planSplitScreenShots,
  type ReframeKeyframe,
  solveOfflineAxisTrack,
  solveOfflineSpeakerTrack,
  type SpeakerTrackingFrame,
  type SplitScreenFaceNorm,
  type SplitScreenPlan,
  type SplitScreenSample,
} from "@clipstack/shared";

const FRAME_W = 320;
const FRAME_H = 240;
const FRAME_BYTES = FRAME_W * FRAME_H * 3;

interface DetectedFace {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  prob: number;
  cx: number;
  area: number;
}

interface TrackedFaceMemory {
  cx: number;
  energy: number;
}

let cachedSessionPromise: Promise<ort.InferenceSession> | null = null;

function resolveUltraFaceModelPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../models/ultraface-rfb-320.onnx"),
    path.resolve(here, "../../models/ultraface-rfb-320.onnx"),
    path.resolve(process.cwd(), "apps/worker/models/ultraface-rfb-320.onnx"),
    path.resolve(process.cwd(), "models/ultraface-rfb-320.onnx"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `UltraFace ONNX model not found. Checked: ${candidates.join(", ")}`,
  );
}

async function getUltraFaceSession(): Promise<ort.InferenceSession> {
  if (!cachedSessionPromise) {
    const modelPath = resolveUltraFaceModelPath();
    cachedSessionPromise = ort.InferenceSession.create(modelPath, {
      executionProviders: ["cpu"],
    });
  }
  return cachedSessionPromise;
}

function clamp01(val: number): number {
  if (!Number.isFinite(val)) return 0.5;
  return Math.min(1, Math.max(0, val));
}

function computeIoU(a: DetectedFace, b: DetectedFace): number {
  const ix1 = Math.max(a.x1, b.x1);
  const iy1 = Math.max(a.y1, b.y1);
  const ix2 = Math.min(a.x2, b.x2);
  const iy2 = Math.min(a.y2, b.y2);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const union = a.area + b.area - inter;
  return union > 0 ? inter / union : 0;
}

function nonMaxSuppression(
  candidates: DetectedFace[],
  iouThreshold = 0.35,
  limit = 5,
): DetectedFace[] {
  const sorted = [...candidates].sort((a, b) => b.prob - a.prob);
  const kept: DetectedFace[] = [];
  for (const cand of sorted) {
    if (kept.every((k) => computeIoU(k, cand) < iouThreshold)) {
      kept.push(cand);
      if (kept.length >= limit) break;
    }
  }
  return kept;
}

function computeMouthMotionEnergy(
  prevRgb: Uint8Array | null,
  currRgb: Uint8Array,
  face: DetectedFace,
): number {
  if (!prevRgb) return 0;

  const h = face.y2 - face.y1;
  const mouthY1 = Math.max(0, Math.floor((face.y1 + h * 0.56) * FRAME_H));
  const mouthY2 = Math.min(FRAME_H - 1, Math.ceil(face.y2 * FRAME_H));
  const boxX1 = Math.max(0, Math.floor(face.x1 * FRAME_W));
  const boxX2 = Math.min(FRAME_W - 1, Math.ceil(face.x2 * FRAME_W));

  if (mouthXValid(boxX1, boxX2, mouthY1, mouthY2) === false) {
    return 0;
  }

  let diffSum = 0;
  let samples = 0;
  for (let y = mouthY1; y <= mouthY2; y += 2) {
    const rowOffset = y * FRAME_W * 3;
    for (let x = boxX1; x <= boxX2; x += 2) {
      const idx = rowOffset + x * 3;
      const dr = Math.abs(currRgb[idx]! - prevRgb[idx]!);
      const dg = Math.abs(currRgb[idx + 1]! - prevRgb[idx + 1]!);
      const db = Math.abs(currRgb[idx + 2]! - prevRgb[idx + 2]!);
      diffSum += (dr + dg + db) / 3;
      samples += 1;
    }
  }

  return samples > 0 ? diffSum / samples : 0;
}

function mouthXValid(x1: number, x2: number, y1: number, y2: number): boolean {
  return x2 > x1 && y2 > y1;
}

async function detectFacesInFrame(
  session: ort.InferenceSession,
  rgbFrame: Uint8Array,
): Promise<DetectedFace[]> {
  const inputData = new Float32Array(3 * FRAME_H * FRAME_W);
  const planeSize = FRAME_H * FRAME_W;

  for (let p = 0; p < planeSize; p++) {
    const src = p * 3;
    inputData[p] = (rgbFrame[src]! - 127.0) / 128.0;
    inputData[planeSize + p] = (rgbFrame[src + 1]! - 127.0) / 128.0;
    inputData[planeSize * 2 + p] = (rgbFrame[src + 2]! - 127.0) / 128.0;
  }

  const inputName = session.inputNames[0] || "input";
  const tensor = new ort.Tensor("float32", inputData, [1, 3, FRAME_H, FRAME_W]);
  const outputs = await session.run({ [inputName]: tensor });

  const outValues = Object.entries(outputs);
  let scoresTensor: ort.Tensor | undefined = outputs["scores"];
  let boxesTensor: ort.Tensor | undefined = outputs["boxes"];

  if (!scoresTensor || !boxesTensor) {
    for (const [name, t] of outValues) {
      const dims = t.dims;
      if (dims[dims.length - 1] === 2 || name.toLowerCase().includes("score")) {
        scoresTensor = t;
      } else if (
        dims[dims.length - 1] === 4 ||
        name.toLowerCase().includes("box")
      ) {
        boxesTensor = t;
      }
    }
  }

  if (!scoresTensor || !boxesTensor) {
    return [];
  }

  const scores = scoresTensor.data as Float32Array;
  const boxes = boxesTensor.data as Float32Array;
  const numAnchors = Math.floor(scores.length / 2);
  const candidates: DetectedFace[] = [];

  for (let i = 0; i < numAnchors; i++) {
    const prob = scores[i * 2 + 1]!;
    if (prob < 0.68) continue;

    const bIdx = i * 4;
    const x1 = clamp01(boxes[bIdx]!);
    const y1 = clamp01(boxes[bIdx + 1]!);
    const x2 = clamp01(boxes[bIdx + 2]!);
    const y2 = clamp01(boxes[bIdx + 3]!);
    const w = x2 - x1;
    const h = y2 - y1;
    if (w < 0.03 || h < 0.04) continue;

    candidates.push({
      x1,
      y1,
      x2,
      y2,
      prob,
      cx: (x1 + x2) / 2,
      area: w * h,
    });
  }

  return nonMaxSuppression(candidates, 0.35, 5);
}

async function streamRawRgbFrames(
  videoPath: string,
  fps: number,
  range: { startSec?: number; durationSec?: number },
  onFrame: (frameIndex: number, frame: Uint8Array) => Promise<void>,
): Promise<void> {
  const args: string[] = ["-v", "error"];
  if (range.startSec !== undefined && range.durationSec !== undefined) {
    args.push(
      "-ss",
      range.startSec.toFixed(3),
      "-i",
      videoPath,
      "-t",
      Math.max(0.2, range.durationSec).toFixed(3),
    );
  } else {
    args.push("-i", videoPath);
  }
  args.push(
    "-vf",
    `fps=${fps},scale=${FRAME_W}:${FRAME_H}`,
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    "pipe:1",
  );

  await new Promise<void>((resolve, reject) => {
    const child = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
    let pending: Buffer = Buffer.alloc(0);
    let stderr = "";
    let frameIndex = 0;
    const framesQueue: Array<{ idx: number; buf: Uint8Array }> = [];
    let draining = false;
    let drainPromise: Promise<void> = Promise.resolve();
    let streamError: Error | null = null;
    let closed = false;

    const drain = (): Promise<void> => {
      if (draining) return drainPromise;
      draining = true;
      drainPromise = (async () => {
        try {
          while (framesQueue.length > 0 && !streamError) {
            const item = framesQueue.shift()!;
            if (framesQueue.length <= 2 && !closed && child.stdout.isPaused()) {
              child.stdout.resume();
            }
            await onFrame(item.idx, item.buf);
          }
        } catch (err) {
          streamError = err instanceof Error ? err : new Error(String(err));
          framesQueue.length = 0;
          child.kill("SIGKILL");
        } finally {
          draining = false;
        }
      })();
      return drainPromise;
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (streamError) return;
      pending =
        pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);

      while (pending.length >= FRAME_BYTES) {
        const frameBuf = Uint8Array.from(pending.subarray(0, FRAME_BYTES));
        pending = pending.subarray(FRAME_BYTES);
        const currentIdx = frameIndex;
        frameIndex += 1;
        framesQueue.push({ idx: currentIdx, buf: frameBuf });
      }

      if (framesQueue.length >= 4 && !child.stdout.isPaused()) {
        child.stdout.pause();
      }
      if (framesQueue.length > 0) {
        void drain();
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 2000) stderr = stderr.slice(-2000);
    });

    child.on("error", (err) => {
      streamError = err;
      reject(err);
    });

    child.on("close", (code) => {
      closed = true;
      const finish = framesQueue.length > 0 ? drain() : drainPromise;
      finish
        .then(() => {
          if (streamError) {
            reject(streamError);
            return;
          }
          if (code !== 0) {
            reject(
              new Error(
                `ffmpeg frame extract failed (code ${code}): ${stderr.trim()}`,
              ),
            );
            return;
          }
          resolve();
        })
        .catch(reject);
    });
  });
}

function getTargetAspectNumeric(aspectRatio: AspectRatio = "9:16"): number {
  return aspectRatio === "1:1" ? 1 : aspectRatio === "16:9" ? 16 / 9 : 9 / 16;
}

function faceCenterToCropRatio(
  faceCenterX: number,
  sourceAspect: number,
  targetAspect = 9 / 16,
): number {
  const cropWidthRatio = Math.min(1, targetAspect / Math.max(0.1, sourceAspect));
  if (cropWidthRatio >= 0.995) return 0.5;
  return clamp01((faceCenterX - cropWidthRatio / 2) / (1 - cropWidthRatio));
}

/**
 * Shared keyframe sampler for dynamic FFmpeg crop expressions:
 * - Never exceeds `maxCount` points (120 by default)
 * - Always keeps the first and last point
 * - Keeps both sides of segment boundaries first (dt <= 0.02s)
 * - Next keeps the largest jumps (|dv| >= 0.05, largest first)
 * - Spreads remaining slots evenly over time
 */
export function sampleKeyframesForExpr<T extends { t: number }>(
  points: T[],
  getVal: (p: T) => number,
  maxCount = 120,
): T[] {
  if (maxCount <= 0 || points.length === 0) return [];
  if (points.length <= maxCount) return points;
  if (maxCount === 1) return [points[0]!];
  if (maxCount === 2) return [points[0]!, points[points.length - 1]!];

  const lastIdx = points.length - 1;
  const selected = new Set<number>([0, lastIdx]);

  // 1. Keep both sides of segment boundaries first
  for (let i = 1; i <= lastIdx && selected.size < maxCount; i++) {
    const dt = points[i]!.t - points[i - 1]!.t;
    if (dt <= 0.02) {
      if (!selected.has(i) && selected.size < maxCount) {
        selected.add(i);
      }
      if (!selected.has(i - 1) && selected.size < maxCount) {
        selected.add(i - 1);
      }
    }
  }

  // 2. Keep largest jumps next
  if (selected.size < maxCount) {
    const jumps: Array<{ idx: number; delta: number }> = [];
    for (let i = 1; i <= lastIdx; i++) {
      const delta = Math.abs(getVal(points[i]!) - getVal(points[i - 1]!));
      if (delta >= 0.05) {
        jumps.push({ idx: i, delta });
      }
    }
    jumps.sort((a, b) => b.delta - a.delta || a.idx - b.idx);
    for (const j of jumps) {
      if (selected.size >= maxCount) break;
      if (!selected.has(j.idx)) {
        selected.add(j.idx);
      }
      if (selected.size < maxCount && !selected.has(j.idx - 1)) {
        selected.add(j.idx - 1);
      }
    }
  }

  // 3. Spread remaining slots evenly over time
  const remaining = maxCount - selected.size;
  if (remaining > 0) {
    const tStart = points[0]!.t;
    const tSpan = points[lastIdx]!.t - tStart;
    for (let k = 1; k <= remaining; k++) {
      const targetT = tStart + (tSpan * k) / (remaining + 1);
      let bestIdx = -1;
      let bestDist = Infinity;
      for (let i = 1; i < lastIdx; i++) {
        if (selected.has(i)) continue;
        const dist = Math.abs(points[i]!.t - targetT);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
      if (bestIdx !== -1) {
        selected.add(bestIdx);
      }
    }
  }

  return [...selected]
    .sort((a, b) => a - b)
    .map((idx) => points[idx]!);
}

/**
 * Appends a segment's moving-subject keyframes onto the combined timeline,
 * inserting a hold keyframe 1 ms before the new segment with the previous x/y
 * so the crop snaps cleanly instead of panning across the cut.
 */
export function appendMovingSubjectSegment(
  all: ReframeKeyframe[],
  segFrames: ReframeKeyframe[],
  offsetSec: number,
): void {
  if (segFrames.length === 0) return;
  if (all.length > 0) {
    const prevLast = all[all.length - 1]!;
    const holdMs = Math.round(offsetSec * 1000) - 1;
    if (holdMs > prevLast.t_ms) {
      all.push({
        t_ms: holdMs,
        x: prevLast.x,
        y: prevLast.y,
      });
    }
  }
  all.push(...segFrames);
}

function simplifyKeyframes(keyframes: CropKeyframe[]): CropKeyframe[] {
  if (keyframes.length <= 2) return keyframes;
  const result: CropKeyframe[] = [keyframes[0]!];

  for (let i = 1; i < keyframes.length - 1; i++) {
    const prev = result[result.length - 1]!;
    const curr = keyframes[i]!;
    const next = keyframes[i + 1]!;
    const deltaFromPrev = Math.abs(curr.x - prev.x);
    const deltaToNext = Math.abs(next.x - curr.x);
    const isCutBoundary = next.t - curr.t <= 0.02 || curr.t - prev.t <= 0.02;

    if (deltaFromPrev >= 0.012 || deltaToNext >= 0.1 || isCutBoundary) {
      result.push(curr);
    }
  }

  result.push(keyframes[keyframes.length - 1]!);
  return result;
}

async function trackRange(options: {
  session: ort.InferenceSession;
  videoPath: string;
  sourceAspect: number;
  targetAspect: number;
  fps: number;
  startSec?: number;
  durationSec?: number;
  offsetSec: number;
}): Promise<CropKeyframe[]> {
  const {
    session,
    videoPath,
    sourceAspect,
    targetAspect,
    fps,
    startSec,
    durationSec,
    offsetSec,
  } = options;

  let prevRgb: Uint8Array | null = null;
  const recentDiffs: number[] = [];
  const dt = 1 / Math.max(0.1, fps);
  const rawFrames: SpeakerTrackingFrame[] = [];

  await streamRawRgbFrames(
    videoPath,
    fps,
    { startSec, durationSec },
    async (frameIdx, rgbFrame) => {
      const localTime = Number((offsetSec + frameIdx * dt).toFixed(3));
      const faces = await detectFacesInFrame(session, rgbFrame);

      const diff = computeFrameSceneDiff(prevRgb, rgbFrame);
      const baseline =
        recentDiffs.length > 0
          ? recentDiffs.reduce((a, b) => a + b, 0) / recentDiffs.length
          : diff;
      const isSceneCut =
        prevRgb !== null &&
        diff >= 26 &&
        (recentDiffs.length < 2 || diff > baseline * 2.4 + 8);

      rawFrames.push({
        t: localTime,
        faces: faces.map((face) => ({
          cx: face.cx,
          cy: clamp01((face.y1 + face.y2) / 2),
          area: face.area,
          prob: face.prob,
          mouthMotion: isSceneCut
            ? 0
            : computeMouthMotionEnergy(prevRgb, rgbFrame, face),
        })),
        ...(isSceneCut ? { sceneCut: true } : {}),
      });

      if (prevRgb !== null) {
        if (isSceneCut) {
          recentDiffs.length = 0;
        } else {
          recentDiffs.push(diff);
          if (recentDiffs.length > 6) recentDiffs.shift();
        }
      }
      prevRgb = rgbFrame;
    },
  );

  return solveOfflineSpeakerTrack({
    frames: rawFrames,
    sourceAspect,
    targetAspect,
    dtSec: dt,
  });
}

/**
 * Tracks faces and active speaker mouth-motion energy across a video (or ordered segments)
 * and outputs normalized horizontal crop offset keyframes [{ t, x }] for the target aspect ratio.
 */
export async function trackSpeakerInVideo(options: {
  videoPath: string;
  sourceWidth: number;
  sourceHeight: number;
  aspectRatio?: AspectRatio;
  segments?: ClipSegment[];
  fps?: number;
  rebaseToZero?: boolean;
}): Promise<CropKeyframe[]> {
  const {
    videoPath,
    sourceWidth,
    sourceHeight,
    aspectRatio = "9:16",
    segments,
    fps = 1,
    rebaseToZero = false,
  } = options;

  const targetAspect = getTargetAspectNumeric(aspectRatio);
  const sourceAspect = sourceWidth / Math.max(1, sourceHeight);
  // Already narrow enough for target aspect (no meaningful horizontal pan room)
  if (sourceAspect <= targetAspect + 0.05) {
    return [];
  }

  const session = await getUltraFaceSession();

  if (!segments || segments.length === 0 || !rebaseToZero) {
    const track = await trackRange({
      session,
      videoPath,
      sourceAspect,
      targetAspect,
      fps,
      offsetSec: 0,
    });
    return simplifyKeyframes(track);
  }

  const combined: CropKeyframe[] = [];
  let offsetSec = 0;

  for (const seg of segments) {
    const segDur = Math.max(0.2, seg.end_sec - seg.start_sec);
    const segTrack = await trackRange({
      session,
      videoPath,
      sourceAspect,
      targetAspect,
      fps,
      startSec: seg.start_sec,
      durationSec: segDur,
      offsetSec,
    });

    const simplifiedSeg = simplifyKeyframes(segTrack);
    if (simplifiedSeg.length > 0 && combined.length > 0) {
      const prevLast = combined[combined.length - 1]!;
      const segFirst = simplifiedSeg[0]!;
      if (offsetSec - prevLast.t > 0.01) {
        combined.push({
          t: Number((offsetSec - 0.005).toFixed(3)),
          x: prevLast.x,
        });
      }
      combined.push({
        t: Number(offsetSec.toFixed(3)),
        x: segFirst.x,
      });
      combined.push(...simplifiedSeg.slice(1));
    } else {
      combined.push(...simplifiedSeg);
    }

    offsetSec = Number((offsetSec + segDur).toFixed(3));
  }

  return simplifyKeyframes(combined);
}

/**
 * Builds a balanced binary decision tree of FFmpeg `if(lt(t,...), left, right)`
 * expressions so nesting depth stays O(log N) (~7 for 120 keyframes) instead of
 * O(N), avoiding FFmpeg libavutil/eval.c's recursion depth limit (~100).
 */
function buildBalancedTimeExpr(
  entries: Array<{ endT: number; expr: string }>,
  lo = 0,
  hi = entries.length - 1,
): string {
  if (lo >= hi) {
    return entries[lo]!.expr;
  }
  const mid = Math.floor((lo + hi) / 2);
  const splitT = entries[mid]!.endT;
  const left = buildBalancedTimeExpr(entries, lo, mid);
  const right = buildBalancedTimeExpr(entries, mid + 1, hi);
  return `if(lt(t,${splitT.toFixed(3)}),${left},${right})`;
}

/**
 * Builds an FFmpeg dynamic `crop` x-offset expression from tracked keyframes.
 */
export function buildDynamicCropXExpr(
  keyframes: CropKeyframe[],
  fallbackRatio: number,
): string {
  const safeFallback = clamp01(fallbackRatio);
  if (keyframes.length === 0) {
    return `(iw-ow)*${safeFallback.toFixed(4)}`;
  }
  if (keyframes.length === 1) {
    return `(iw-ow)*${clamp01(keyframes[0]!.x).toFixed(4)}`;
  }

  // Keep expression bounded while preserving endpoints, cut boundaries, largest jumps, and even time coverage
  const sampled = sampleKeyframesForExpr(keyframes, (k) => k.x, 120);

  const entries: Array<{ endT: number; expr: string }> = [];
  for (let i = 0; i < sampled.length - 1; i++) {
    const a = sampled[i]!;
    const b = sampled[i + 1]!;
    const t0 = a.t;
    const t1 = b.t;
    const x0 = clamp01(a.x);
    const x1 = clamp01(b.x);
    const dt = t1 - t0;

    let segExpr: string;
    if (dt < 0.005 || Math.abs(x1 - x0) < 0.004) {
      segExpr = x0.toFixed(4);
    } else {
      const dx = x1 - x0;
      const dxTerm = dx >= 0 ? `+${dx.toFixed(4)}` : `${dx.toFixed(4)}`;
      segExpr = `${x0.toFixed(4)}${dxTerm}*(t-${t0.toFixed(3)})/${dt.toFixed(3)}`;
    }
    entries.push({ endT: t1, expr: segExpr });
  }
  entries.push({
    endT: Number.POSITIVE_INFINITY,
    expr: clamp01(sampled[sampled.length - 1]!.x).toFixed(4),
  });

  const expr = buildBalancedTimeExpr(entries);
  return `(iw-ow)*(${expr})`;
}

function computeMotionCentroid(
  prevRgb: Uint8Array | null,
  currRgb: Uint8Array,
): { cx: number; cy: number; energy: number } | null {
  if (!prevRgb) return null;
  let weightSum = 0;
  let sumX = 0;
  let sumY = 0;

  for (let y = 8; y < FRAME_H - 8; y += 4) {
    const rowOffset = y * FRAME_W * 3;
    for (let x = 8; x < FRAME_W - 8; x += 4) {
      const idx = rowOffset + x * 3;
      const diff =
        (Math.abs(currRgb[idx]! - prevRgb[idx]!) +
          Math.abs(currRgb[idx + 1]! - prevRgb[idx + 1]!) +
          Math.abs(currRgb[idx + 2]! - prevRgb[idx + 2]!)) /
        3;
      if (diff >= 18) {
        weightSum += diff;
        sumX += diff * (x / FRAME_W);
        sumY += diff * (y / FRAME_H);
      }
    }
  }

  if (weightSum < 1500) return null;
  return {
    cx: clamp01(sumX / weightSum),
    cy: clamp01(sumY / weightSum),
    energy: weightSum,
  };
}

/**
 * Pro-only moving-subject tracking: combines higher-FPS UltraFace detections with
 * frame-to-frame motion-saliency centroids so moving people or objects are tracked smoothly.
 */
export async function trackMovingSubjectInVideo(options: {
  videoPath: string;
  sourceWidth: number;
  sourceHeight: number;
  aspectRatio?: AspectRatio;
  segments?: ClipSegment[];
  fps?: number;
  rebaseToZero?: boolean;
}): Promise<ReframeKeyframe[]> {
  const {
    videoPath,
    sourceWidth,
    sourceHeight,
    aspectRatio = "9:16",
    segments,
    fps = 4,
    rebaseToZero = true,
  } = options;

  const targetAspect = getTargetAspectNumeric(aspectRatio);
  const sourceAspect = sourceWidth / Math.max(1, sourceHeight);
  const session = await getUltraFaceSession();

  const cropRatioFromSubject = (subjectX: number, subjectY: number) => {
    const windowW = Math.min(1, targetAspect / Math.max(0.1, sourceAspect));
    const windowH = Math.min(1, sourceAspect / Math.max(0.1, targetAspect));
    const slackX = 1 - windowW;
    const slackY = 1 - windowH;
    const xRatio = slackX > 0.01 ? clamp01((subjectX - windowW / 2) / slackX) : 0.5;
    const yRatio = slackY > 0.01 ? clamp01((subjectY - windowH / 2) / slackY) : 0.5;
    return { xRatio, yRatio };
  };

  const trackSegment = async (startSec?: number, durationSec?: number, offsetSec = 0) => {
    const dt = 1 / Math.max(0.1, fps);
    let prevRgb: Uint8Array | null = null;
    const recentDiffs: number[] = [];
    let lastX = 0.5;
    let lastY = 0.5;
    let activeFaceCx: number | null = null;
    let activeMissingSec = 0;
    let challengerCx: number | null = null;
    let challengerStartSec: number | null = null;
    const rawSamples: Array<{ t: number; x: number; y: number; hardCut: boolean }> = [];

    await streamRawRgbFrames(
      videoPath,
      fps,
      startSec !== undefined && durationSec !== undefined
        ? { startSec, durationSec }
        : {},
      async (frameIndex, rgbFrame) => {
        const localTime = Number((offsetSec + frameIndex / fps).toFixed(3));
        const faces = await detectFacesInFrame(session, rgbFrame);
        const diff = computeFrameSceneDiff(prevRgb, rgbFrame);
        const baseline =
          recentDiffs.length > 0
            ? recentDiffs.reduce((a, b) => a + b, 0) / recentDiffs.length
            : diff;
        const isSceneCut =
          prevRgb !== null &&
          diff >= 26 &&
          (recentDiffs.length < 2 || diff > baseline * 2.4 + 8);
        const motion = isSceneCut ? null : computeMotionCentroid(prevRgb, rgbFrame);

        let targetX = lastX;
        let targetY = lastY;
        let hardCut = isSceneCut;

        if (faces.length > 0) {
          const scored = faces
            .map((face) => {
              const mouth = isSceneCut
                ? 0
                : computeMouthMotionEnergy(prevRgb, rgbFrame, face);
              const score = face.area * 2 + mouth * 0.08 + face.prob;
              return { face, score };
            })
            .sort((a, b) => b.score - a.score);
          const top = scored[0]!;
          let chosenFace = top.face;

          if (activeFaceCx === null || isSceneCut) {
            chosenFace = top.face;
            activeFaceCx = top.face.cx;
            activeMissingSec = 0;
            challengerCx = null;
            challengerStartSec = null;
          } else {
            const match = scored.find(
              (s) => Math.abs(s.face.cx - activeFaceCx!) < 0.16,
            );
            if (!match) {
              activeMissingSec += dt;
              if (activeMissingSec + 1e-4 >= 0.8) {
                chosenFace = top.face;
                activeFaceCx = top.face.cx;
                activeMissingSec = 0;
                hardCut = true;
                challengerCx = null;
                challengerStartSec = null;
              } else {
                rawSamples.push({ t: localTime, x: lastX, y: lastY, hardCut: false });
                prevRgb = rgbFrame;
                return;
              }
            } else {
              activeMissingSec = 0;
              if (
                top.face !== match.face &&
                top.score >= match.score * 1.45
              ) {
                if (
                  challengerCx === null ||
                  Math.abs(challengerCx - top.face.cx) >= 0.16
                ) {
                  challengerCx = top.face.cx;
                  challengerStartSec = localTime;
                }
                if (localTime - challengerStartSec! + dt + 1e-4 >= 0.9) {
                  chosenFace = top.face;
                  activeFaceCx = top.face.cx;
                  challengerCx = null;
                  challengerStartSec = null;
                  hardCut = true;
                } else {
                  chosenFace = match.face;
                  activeFaceCx = match.face.cx;
                }
              } else {
                challengerCx = null;
                challengerStartSec = null;
                chosenFace = match.face;
                activeFaceCx = match.face.cx;
              }
            }
          }

          const faceCy = clamp01((chosenFace.y1 + chosenFace.y2) / 2);
          const subjectX =
            motion && Math.abs(motion.cx - chosenFace.cx) < 0.25
              ? chosenFace.cx * 0.8 + motion.cx * 0.2
              : chosenFace.cx;
          const mapped = cropRatioFromSubject(subjectX, faceCy);
          targetX = mapped.xRatio;
          targetY = mapped.yRatio;
        } else if (motion && activeFaceCx === null) {
          // Only follow motion saliency when no face has been locked yet
          const mapped = cropRatioFromSubject(motion.cx, motion.cy);
          targetX = mapped.xRatio;
          targetY = mapped.yRatio;
        }

        lastX = targetX;
        lastY = targetY;
        rawSamples.push({ t: localTime, x: targetX, y: targetY, hardCut });

        if (prevRgb !== null) {
          if (isSceneCut) {
            recentDiffs.length = 0;
          } else {
            recentDiffs.push(diff);
            if (recentDiffs.length > 6) recentDiffs.shift();
          }
        }
        prevRgb = rgbFrame;
      },
    );

    return solveOfflineAxisTrack({ samples: rawSamples }).map((pt) => ({
      t_ms: Math.round(pt.t * 1000),
      x: pt.x,
      y: pt.y,
    }));
  };

  if (!segments || segments.length === 0 || !rebaseToZero) {
    return trackSegment();
  }

  const all: ReframeKeyframe[] = [];
  let offsetSec = 0;
  for (const seg of segments) {
    const segDur = Math.max(0.2, seg.end_sec - seg.start_sec);
    const segFrames = await trackSegment(seg.start_sec, segDur, offsetSec);
    appendMovingSubjectSegment(all, segFrames, offsetSec);
    offsetSec = Number((offsetSec + segDur).toFixed(3));
  }
  return all;
}

function computeFrameSceneDiff(
  prevRgb: Uint8Array | null,
  currRgb: Uint8Array,
): number {
  if (!prevRgb) return 0;
  let diffSum = 0;
  let samples = 0;
  // Subsample every 4th pixel for <0.1ms scene-cut detection per frame
  for (let y = 4; y < FRAME_H - 4; y += 4) {
    const rowOffset = y * FRAME_W * 3;
    for (let x = 4; x < FRAME_W - 4; x += 4) {
      const idx = rowOffset + x * 3;
      diffSum +=
        (Math.abs(currRgb[idx]! - prevRgb[idx]!) +
          Math.abs(currRgb[idx + 1]! - prevRgb[idx + 1]!) +
          Math.abs(currRgb[idx + 2]! - prevRgb[idx + 2]!)) /
        3;
      samples += 1;
    }
  }
  return samples > 0 ? diffSum / samples : 0;
}

/**
 * Samples faces and hard scene cuts across a clip's ordered segments on the
 * concatenated 0-based timeline, returning a steady Split Screen shot plan.
 * Reuses the local CPU UltraFace ONNX model (zero cloud/API cost).
 */
export async function computeSplitScreenPlanForClip(options: {
  videoPath: string;
  sourceWidth: number;
  sourceHeight: number;
  aspectRatio: AspectRatio;
  segments: ClipSegment[];
  fps?: number;
  holdSec?: number;
}): Promise<SplitScreenPlan> {
  const {
    videoPath,
    sourceWidth,
    sourceHeight,
    aspectRatio,
    segments,
    fps = 2,
    holdSec = 1.5,
  } = options;

  const safeFps = Math.max(0.5, Math.min(4, fps));
  const dt = 1 / safeFps;
  const session = await getUltraFaceSession();
  const samples: SplitScreenSample[] = [];
  let offsetSec = 0;

  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const seg = segments[segIdx]!;
    const segDur = Math.max(0.2, seg.end_sec - seg.start_sec);
    let prevRgb: Uint8Array | null = null;
    const recentDiffs: number[] = [];

    await streamRawRgbFrames(
      videoPath,
      safeFps,
      { startSec: seg.start_sec, durationSec: segDur },
      async (frameIdx, rgbFrame) => {
        const t = Number((offsetSec + frameIdx * dt).toFixed(3));
        const detected = await detectFacesInFrame(session, rgbFrame);
        const faces: SplitScreenFaceNorm[] = detected.map((f) => ({
          x1: f.x1,
          y1: f.y1,
          x2: f.x2,
          y2: f.y2,
          prob: f.prob,
          cx: f.cx,
          cy: clamp01((f.y1 + f.y2) / 2),
          area: f.area,
        }));

        const diff = computeFrameSceneDiff(prevRgb, rgbFrame);
        const baseline =
          recentDiffs.length > 0
            ? recentDiffs.reduce((a, b) => a + b, 0) / recentDiffs.length
            : diff;
        const isCutInStream =
          prevRgb !== null &&
          diff >= 26 &&
          (recentDiffs.length < 2 || diff > baseline * 2.4 + 8);
        const isSegmentBoundary = segIdx > 0 && frameIdx === 0;

        samples.push({
          t,
          faces,
          ...(isCutInStream || isSegmentBoundary ? { sceneCut: true } : {}),
        });

        if (prevRgb !== null) {
          recentDiffs.push(diff);
          if (recentDiffs.length > 6) recentDiffs.shift();
        }
        prevRgb = rgbFrame;
      },
    );

    offsetSec = Number((offsetSec + segDur).toFixed(3));
  }

  const totalDur = Math.max(0.2, getSegmentsTotalDuration(segments));
  return planSplitScreenShots({
    samples,
    durationSec: totalDur,
    sourceWidth,
    sourceHeight,
    aspectRatio,
    segmentsKey: getSplitScreenSegmentsKey(segments),
    holdSec,
    sampleDtSec: dt,
  });
}

export function buildDynamicCropAxisExpr(
  keyframes: Array<{ t: number; v: number }>,
  axis: "x" | "y",
  fallbackRatio: number,
): string {
  const maxSpan = axis === "x" ? "(iw-ow)" : "(ih-oh)";
  const safeFallback = clamp01(fallbackRatio);
  if (keyframes.length === 0) {
    return `${maxSpan}*${safeFallback.toFixed(4)}`;
  }
  if (keyframes.length === 1) {
    return `${maxSpan}*${clamp01(keyframes[0]!.v).toFixed(4)}`;
  }

  // Keep expression bounded while preserving endpoints, cut boundaries, largest jumps, and even time coverage
  const sampled = sampleKeyframesForExpr(keyframes, (k) => k.v, 120);

  const entries: Array<{ endT: number; expr: string }> = [];
  for (let i = 0; i < sampled.length - 1; i++) {
    const a = sampled[i]!;
    const b = sampled[i + 1]!;
    const dt = b.t - a.t;
    const v0 = clamp01(a.v);
    const v1 = clamp01(b.v);

    let segExpr: string;
    if (dt < 0.005 || Math.abs(v1 - v0) < 0.004) {
      segExpr = v0.toFixed(4);
    } else {
      const dv = v1 - v0;
      const dvTerm = dv >= 0 ? `+${dv.toFixed(4)}` : `${dv.toFixed(4)}`;
      segExpr = `${v0.toFixed(4)}${dvTerm}*(t-${a.t.toFixed(3)})/${dt.toFixed(3)}`;
    }
    entries.push({ endT: b.t, expr: segExpr });
  }
  entries.push({
    endT: Number.POSITIVE_INFINITY,
    expr: clamp01(sampled[sampled.length - 1]!.v).toFixed(4),
  });

  const expr = buildBalancedTimeExpr(entries);
  return `${maxSpan}*(${expr})`;
}

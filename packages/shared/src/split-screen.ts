import type { AspectRatio } from "./plans.js";
import type { ClipSegment } from "./types.js";

export type SplitScreenSubLayout = "split" | "single" | "fit_blur";

export type SplitScreenCaptionPlacement = "seam" | "bottom" | "top";

export interface SplitScreenRectNorm {
  /** Normalized source crop rectangle in [0, 1] relative to source width/height */
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SplitScreenFaceNorm {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  prob: number;
  cx: number;
  cy: number;
  area: number;
}

export interface SplitScreenSample {
  /** Timeline timestamp relative to the clip's concatenated playback timeline (0-based, sec) */
  t: number;
  faces: SplitScreenFaceNorm[];
  /** True when a hard camera/scene cut occurred at or just before this sample */
  sceneCut?: boolean;
}

export interface SplitScreenShotPlan {
  start_sec: number;
  end_sec: number;
  layout: SplitScreenSubLayout;
  /** Source crop for the top panel when layout === "split" */
  top?: SplitScreenRectNorm;
  /** Source crop for the bottom panel when layout === "split" */
  bottom?: SplitScreenRectNorm;
  /** Source crop for single-person framing when layout === "single" */
  single?: SplitScreenRectNorm;
  /** Vertical caption placement hint so captions stay off faces */
  caption_placement: SplitScreenCaptionPlacement;
  reason?: string;
}

export interface SplitScreenPlan {
  version: 1;
  aspect_ratio: AspectRatio;
  source_width: number;
  source_height: number;
  duration_sec: number;
  segments_key: string;
  shots: SplitScreenShotPlan[];
  computed_at: string;
}

export interface PlanSplitScreenOptions {
  samples: SplitScreenSample[];
  durationSec: number;
  sourceWidth: number;
  sourceHeight: number;
  aspectRatio: AspectRatio;
  segmentsKey: string;
  /** Seconds a new face count must persist before switching layouts (default: 1.5s) */
  holdSec?: number;
  /** Approximate spacing between samples in seconds (inferred if omitted) */
  sampleDtSec?: number;
  computedAt?: string;
}

function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.min(max, Math.max(min, val));
}

function round4(val: number): number {
  return Number(val.toFixed(4));
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = clamp((sorted.length - 1) * p, 0, sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return sorted[lo]! * (1 - frac) + sorted[hi]! * frac;
}

export function getSplitScreenSegmentsKey(segments: ClipSegment[]): string {
  return segments
    .map((s) => `${Number(s.start_sec).toFixed(2)}-${Number(s.end_sec).toFixed(2)}`)
    .join("|");
}

export function isSplitScreenPlanFresh(
  plan: SplitScreenPlan | null | undefined,
  aspectRatio: AspectRatio,
  segments: ClipSegment[],
): plan is SplitScreenPlan {
  if (!plan || plan.version !== 1 || !Array.isArray(plan.shots) || plan.shots.length === 0) {
    return false;
  }
  return (
    plan.aspect_ratio === aspectRatio &&
    plan.segments_key === getSplitScreenSegmentsKey(segments)
  );
}

export function getTargetAspectNumeric(aspectRatio: AspectRatio): number {
  if (aspectRatio === "1:1") return 1;
  if (aspectRatio === "16:9") return 16 / 9;
  return 9 / 16;
}

/**
 * Output aspect ratio of each half-height stacked panel inside the target canvas.
 */
export function getSplitPanelAspectNumeric(aspectRatio: AspectRatio): number {
  return getTargetAspectNumeric(aspectRatio) * 2;
}

/**
 * Keep only prominent faces so tiny background posters or distant bystanders
 * do not hijack the layout decision.
 */
export function filterProminentFaces(faces: SplitScreenFaceNorm[]): SplitScreenFaceNorm[] {
  if (!Array.isArray(faces) || faces.length === 0) return [];
  const valid = faces.filter(
    (f) =>
      Number.isFinite(f.x1) &&
      Number.isFinite(f.y1) &&
      Number.isFinite(f.x2) &&
      Number.isFinite(f.y2) &&
      f.x2 > f.x1 &&
      f.y2 > f.y1 &&
      f.area >= 0.006,
  );
  if (valid.length === 0) return [];
  const ranked = [...valid].sort((a, b) => b.area * b.prob - a.area * a.prob);
  const largestArea = Math.max(...ranked.map((f) => f.area));
  return ranked
    .filter((f) => f.area >= largestArea * 0.22)
    .slice(0, 2)
    .sort((a, b) => a.cx - b.cx);
}

interface BoxSummary {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  cx: number;
  cy: number;
  w: number;
  h: number;
}

function summarizeFaces(faces: SplitScreenFaceNorm[]): BoxSummary {
  const x1 = clamp(percentile(faces.map((f) => f.x1), 0.15), 0, 1);
  const y1 = clamp(percentile(faces.map((f) => f.y1), 0.15), 0, 1);
  const x2 = clamp(percentile(faces.map((f) => f.x2), 0.85), x1 + 0.01, 1);
  const y2 = clamp(percentile(faces.map((f) => f.y2), 0.85), y1 + 0.01, 1);
  const cx = clamp(median(faces.map((f) => f.cx)), 0, 1);
  const cy = clamp(median(faces.map((f) => f.cy)), 0, 1);
  return { x1, y1, x2, y2, cx, cy, w: x2 - x1, h: y2 - y1 };
}

/**
 * Computes an aspect-preserving normalized crop rectangle centered on a face
 * within horizontal bounds `[boundLeft, boundRight]` while keeping headroom
 * above the face and preventing slicing. Returns null if the face cannot fit
 * cleanly without over-zooming or clipping.
 */
function computeFaceCropRectInBounds(opts: {
  face: BoxSummary;
  sourceAspect: number;
  targetAspect: number;
  boundLeft: number;
  boundRight: number;
  preferredCenterYFraction?: number;
  minCropW?: number;
  minCropH?: number;
}): SplitScreenRectNorm | null {
  const {
    face,
    sourceAspect,
    targetAspect,
    boundLeft,
    boundRight,
    preferredCenterYFraction = 0.44,
    minCropW = 0.18,
    minCropH = 0.24,
  } = opts;

  const regionW = boundRight - boundLeft;
  if (regionW <= 0.05) return null;

  // Full-height crop width in normalized source coords for targetAspect
  const fullHeightW = Math.min(1, targetAspect / Math.max(0.1, sourceAspect));
  let cropW = Math.min(fullHeightW, regionW);
  let cropH = (cropW * sourceAspect) / Math.max(0.1, targetAspect);

  if (cropH > 1) {
    cropH = 1;
    cropW = Math.min(regionW, targetAspect / Math.max(0.1, sourceAspect));
  }

  // Ensure crop is large enough to avoid blurry over-zooming and holds the full face
  const headMarginY = Math.max(0.03, face.h * 0.24);
  const chinMarginY = Math.max(0.025, face.h * 0.18);
  const sideMarginX = Math.max(0.015, face.w * 0.15);

  const requiredW = Math.max(minCropW, face.w + sideMarginX * 2);
  const requiredH = Math.max(minCropH, face.h + headMarginY + chinMarginY);

  if (cropW + 1e-4 < requiredW || cropH + 1e-4 < requiredH) {
    return null;
  }

  // Center horizontally around face, clamped strictly inside [boundLeft, boundRight]
  let x = clamp(face.cx - cropW / 2, boundLeft, boundRight - cropW);
  // Make sure horizontal face bounds stay strictly inside crop
  if (face.x1 - sideMarginX < x) {
    x = clamp(face.x1 - sideMarginX, boundLeft, boundRight - cropW);
  }
  if (face.x2 + sideMarginX > x + cropW) {
    x = clamp(face.x2 + sideMarginX - cropW, boundLeft, boundRight - cropW);
  }

  // Check face isn't sliced horizontally after clamping
  if (face.x1 < x + 0.002 || face.x2 > x + cropW - 0.002) {
    return null;
  }

  // Position face vertically with headroom bias (0.44 from top of panel)
  let y = clamp(face.cy - cropH * preferredCenterYFraction, 0, 1 - cropH);
  if (face.y1 - headMarginY < y) {
    y = clamp(face.y1 - headMarginY, 0, 1 - cropH);
  }
  if (face.y2 + chinMarginY > y + cropH) {
    y = clamp(face.y2 + chinMarginY - cropH, 0, 1 - cropH);
  }

  // Check face isn't sliced vertically after clamping
  if (face.y1 < y + 0.002 || face.y2 > y + cropH - 0.002) {
    return null;
  }

  return {
    x: round4(x),
    y: round4(y),
    w: round4(cropW),
    h: round4(cropH),
  };
}

/**
 * Evaluates whether two faces can be cleanly cropped into separate top/bottom
 * panels without slicing either face or overlapping the separating midline.
 */
export function computeSplitPairRects(opts: {
  left: BoxSummary;
  right: BoxSummary;
  sourceAspect: number;
  aspectRatio: AspectRatio;
}): { top: SplitScreenRectNorm; bottom: SplitScreenRectNorm } | null {
  const { left, right, sourceAspect, aspectRatio } = opts;
  const panelAspect = getSplitPanelAspectNumeric(aspectRatio);

  // Two faces touching, overlapping, or too close horizontally cannot be cleanly split
  const gap = right.x1 - left.x2;
  const minGap = 0.04;
  if (gap < minGap) {
    return null;
  }

  // Place a strict vertical separation wall between the two faces with safety margin
  const safety = Math.min(0.02, gap * 0.35);
  const midWall = (left.x2 + right.x1) / 2;
  const leftBoundRight = midWall - safety;
  const rightBoundLeft = midWall + safety;

  const top = computeFaceCropRectInBounds({
    face: left,
    sourceAspect,
    targetAspect: panelAspect,
    boundLeft: 0,
    boundRight: leftBoundRight,
    preferredCenterYFraction: 0.43,
    minCropW: 0.2,
    minCropH: 0.24,
  });

  const bottom = computeFaceCropRectInBounds({
    face: right,
    sourceAspect,
    targetAspect: panelAspect,
    boundLeft: rightBoundLeft,
    boundRight: 1,
    preferredCenterYFraction: 0.43,
    minCropW: 0.2,
    minCropH: 0.24,
  });

  if (!top || !bottom) {
    return null;
  }

  // Final strict non-overlap & non-slicing guard
  if (top.x + top.w > right.x1 + 0.002 || bottom.x < left.x2 - 0.002) {
    return null;
  }

  return { top, bottom };
}

function classifySingleFaceCaptionPlacement(
  face: BoxSummary,
  crop: SplitScreenRectNorm,
): SplitScreenCaptionPlacement {
  const faceBottomInCrop = (face.y2 - crop.y) / Math.max(0.01, crop.h);
  // Standard bottom caption zone starts around ~72% down the frame; if the face
  // sits low enough to risk being covered, move captions to the top safe zone.
  if (faceBottomInCrop > 0.7) {
    return "top";
  }
  return "bottom";
}

function classifyFitBlurCaptionPlacement(
  faces: BoxSummary[],
  sourceAspect: number,
  aspectRatio: AspectRatio,
): SplitScreenCaptionPlacement {
  const outAspect = getTargetAspectNumeric(aspectRatio);
  // When output is taller than source (e.g. 9:16 with 16:9 video), blurred bars
  // sit above and below the video so bottom captions never touch faces.
  if (sourceAspect > outAspect * 1.15) {
    return "bottom";
  }
  if (faces.length === 0) return "bottom";
  const lowestY2 = Math.max(...faces.map((f) => f.y2));
  return lowestY2 > 0.72 ? "top" : "bottom";
}

function classifySampleRawLayout(
  rawFaces: SplitScreenFaceNorm[],
  sourceAspect: number,
  aspectRatio: AspectRatio,
): { layout: SplitScreenSubLayout; reason: string; faces: SplitScreenFaceNorm[] } {
  const faces = filterProminentFaces(rawFaces);
  if (faces.length === 0) {
    return { layout: "fit_blur", reason: "no_face", faces: [] };
  }
  if (faces.length === 1) {
    return { layout: "single", reason: "single_face", faces };
  }
  // 2 faces — check if they are far enough apart to crop cleanly without slicing
  const left = summarizeFaces([faces[0]!]);
  const right = summarizeFaces([faces[1]!]);
  const pair = computeSplitPairRects({ left, right, sourceAspect, aspectRatio });
  if (!pair) {
    return { layout: "fit_blur", reason: "faces_too_close", faces };
  }
  return { layout: "split", reason: "two_faces", faces };
}

function inferSampleDtSec(samples: SplitScreenSample[], fallback = 0.5): number {
  if (samples.length < 2) return fallback;
  const diffs: number[] = [];
  for (let i = 1; i < samples.length; i++) {
    const dt = samples[i]!.t - samples[i - 1]!.t;
    if (dt > 0.01 && dt < 10) diffs.push(dt);
  }
  return diffs.length > 0 ? median(diffs) : fallback;
}

function pickInitialLayout(
  classified: Array<{ t: number; layout: SplitScreenSubLayout }>,
  holdSec: number,
): SplitScreenSubLayout {
  if (classified.length === 0) return "fit_blur";
  const startT = classified[0]!.t;
  const windowItems = classified.filter((c) => c.t - startT <= holdSec + 1e-4);
  const counts: Record<SplitScreenSubLayout, number> = {
    split: 0,
    single: 0,
    fit_blur: 0,
  };
  for (const item of windowItems) counts[item.layout] += 1;
  if (counts.split >= counts.single && counts.split >= counts.fit_blur && counts.split > 0) {
    return "split";
  }
  if (counts.single >= counts.fit_blur && counts.single > 0) {
    return "single";
  }
  return "fit_blur";
}

/**
 * Turns timestamped face detections (and optional scene-cut flags) into a steady,
 * hysteresis-stabilized Split Screen shot plan that guarantees:
 * - Single missed detections never flip layouts (requires `holdSec`, default 1.5s)
 * - Two faces too close to crop separately fall back to `fit_blur`
 * - Zero faces fall back to `fit_blur`
 * - Single person falls back to steady single-person crop (`single`)
 * - Panel crops never slice either detected face
 * - Captions stay off faces (`seam` on split shots, `bottom`/`top` on single/fit_blur)
 */
export function planSplitScreenShots(opts: PlanSplitScreenOptions): SplitScreenPlan {
  const {
    samples,
    durationSec,
    sourceWidth,
    sourceHeight,
    aspectRatio,
    segmentsKey,
    holdSec = 1.5,
    computedAt = new Date().toISOString(),
  } = opts;

  const safeDur = Math.max(0.2, Number(durationSec.toFixed(3)));
  const sourceAspect = Math.max(0.1, sourceWidth) / Math.max(1, sourceHeight);

  if (!Array.isArray(samples) || samples.length === 0) {
    return {
      version: 1,
      aspect_ratio: aspectRatio,
      source_width: sourceWidth,
      source_height: sourceHeight,
      duration_sec: safeDur,
      segments_key: segmentsKey,
      shots: [
        {
          start_sec: 0,
          end_sec: safeDur,
          layout: "fit_blur",
          caption_placement: "bottom",
          reason: "no_samples",
        },
      ],
      computed_at: computedAt,
    };
  }

  const ordered = [...samples].sort((a, b) => a.t - b.t);
  const dt = opts.sampleDtSec ?? inferSampleDtSec(ordered, 0.5);

  const classified = ordered.map((s) => ({
    t: clamp(s.t, 0, safeDur),
    sceneCut: Boolean(s.sceneCut),
    ...classifySampleRawLayout(s.faces, sourceAspect, aspectRatio),
  }));

  // 1. Duration-based hysteresis: require a new layout to hold continuously for >= holdSec
  const segments: Array<{ start_sec: number; end_sec: number; layout: SplitScreenSubLayout }> = [];
  let currentLayout = pickInitialLayout(classified, holdSec);
  let segStartSec = 0;
  let pendingLayout: SplitScreenSubLayout | null = null;
  let pendingStartSec: number | null = null;

  for (let i = 0; i < classified.length; i++) {
    const item = classified[i]!;
    if (item.layout === currentLayout) {
      pendingLayout = null;
      pendingStartSec = null;
      continue;
    }

    if (pendingLayout !== item.layout) {
      pendingLayout = item.layout;
      pendingStartSec = item.t;
    }

    const heldDur = item.t - pendingStartSec! + dt;
    if (heldDur + 1e-4 >= holdSec) {
      // Snap switch point to a nearby scene cut within ±0.5s if one exists
      let switchAt = pendingStartSec!;
      for (const cand of classified) {
        if (cand.sceneCut && Math.abs(cand.t - switchAt) <= 0.5 && cand.t > segStartSec + 0.1) {
          switchAt = cand.t;
          break;
        }
      }
      if (switchAt > segStartSec + 0.05) {
        segments.push({
          start_sec: Number(segStartSec.toFixed(3)),
          end_sec: Number(switchAt.toFixed(3)),
          layout: currentLayout,
        });
        segStartSec = switchAt;
      }
      currentLayout = pendingLayout;
      pendingLayout = null;
      pendingStartSec = null;
    }
  }

  segments.push({
    start_sec: Number(segStartSec.toFixed(3)),
    end_sec: safeDur,
    layout: currentLayout,
  });

  // 2. Merge adjacent identical layouts (defensive cleanup)
  const merged: typeof segments = [];
  for (const seg of segments) {
    if (seg.end_sec <= seg.start_sec + 0.02) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.layout === seg.layout) {
      prev.end_sec = seg.end_sec;
    } else {
      merged.push({ ...seg });
    }
  }
  if (merged.length > 0) {
    merged[0]!.start_sec = 0;
    merged[merged.length - 1]!.end_sec = safeDur;
  }

  // 3. Build steady median/percentile crop boxes per shot with final non-slicing guards
  const singleAspect = getTargetAspectNumeric(aspectRatio);
  const shots: SplitScreenShotPlan[] = [];

  for (const seg of merged) {
    const inShot = classified.filter(
      (c) => c.t >= seg.start_sec - 1e-4 && c.t <= seg.end_sec + 1e-4,
    );

    if (seg.layout === "split") {
      const twoFaceFrames = inShot.filter((c) => c.faces.length === 2);
      if (twoFaceFrames.length === 0) {
        shots.push({
          start_sec: seg.start_sec,
          end_sec: seg.end_sec,
          layout: "fit_blur",
          caption_placement: "bottom",
          reason: "no_face_pair_in_shot",
        });
        continue;
      }
      const leftSummary = summarizeFaces(twoFaceFrames.map((f) => f.faces[0]!));
      const rightSummary = summarizeFaces(twoFaceFrames.map((f) => f.faces[1]!));
      const pair = computeSplitPairRects({
        left: leftSummary,
        right: rightSummary,
        sourceAspect,
        aspectRatio,
      });
      if (!pair) {
        shots.push({
          start_sec: seg.start_sec,
          end_sec: seg.end_sec,
          layout: "fit_blur",
          caption_placement: "bottom",
          reason: "faces_too_close",
        });
        continue;
      }
      shots.push({
        start_sec: seg.start_sec,
        end_sec: seg.end_sec,
        layout: "split",
        top: pair.top,
        bottom: pair.bottom,
        caption_placement: "seam",
        reason: "two_faces",
      });
    } else if (seg.layout === "single") {
      const oneFaceFrames = inShot.filter((c) => c.faces.length >= 1);
      if (oneFaceFrames.length === 0) {
        shots.push({
          start_sec: seg.start_sec,
          end_sec: seg.end_sec,
          layout: "fit_blur",
          caption_placement: "bottom",
          reason: "no_face",
        });
        continue;
      }
      const targetFaces = oneFaceFrames.map((f) => {
        if (f.faces.length === 1) return f.faces[0]!;
        return [...f.faces].sort((a, b) => b.area * b.prob - a.area * a.prob)[0]!;
      });
      const summary = summarizeFaces(targetFaces);
      const crop = computeFaceCropRectInBounds({
        face: summary,
        sourceAspect,
        targetAspect: singleAspect,
        boundLeft: 0,
        boundRight: 1,
        preferredCenterYFraction: 0.42,
        minCropW: 0.15,
        minCropH: 0.2,
      });
      if (!crop) {
        shots.push({
          start_sec: seg.start_sec,
          end_sec: seg.end_sec,
          layout: "fit_blur",
          caption_placement: classifyFitBlurCaptionPlacement([summary], sourceAspect, aspectRatio),
          reason: "single_face_unfit_crop",
        });
        continue;
      }
      shots.push({
        start_sec: seg.start_sec,
        end_sec: seg.end_sec,
        layout: "single",
        single: crop,
        caption_placement: classifySingleFaceCaptionPlacement(summary, crop),
        reason: "single_face",
      });
    } else {
      const anyFaces = inShot.flatMap((c) => c.faces);
      const reason =
        inShot.some((c) => c.reason === "faces_too_close")
          ? "faces_too_close"
          : "no_face";
      const summaries = anyFaces.length > 0 ? [summarizeFaces(anyFaces)] : [];
      shots.push({
        start_sec: seg.start_sec,
        end_sec: seg.end_sec,
        layout: "fit_blur",
        caption_placement: classifyFitBlurCaptionPlacement(
          summaries,
          sourceAspect,
          aspectRatio,
        ),
        reason,
      });
    }
  }

  // Final merge in case a shot fell back to fit_blur next to another fit_blur
  const finalShots: SplitScreenShotPlan[] = [];
  for (const shot of shots) {
    const prev = finalShots[finalShots.length - 1];
    if (
      prev &&
      prev.layout === shot.layout &&
      prev.layout === "fit_blur" &&
      prev.caption_placement === shot.caption_placement
    ) {
      prev.end_sec = shot.end_sec;
    } else {
      finalShots.push(shot);
    }
  }

  return {
    version: 1,
    aspect_ratio: aspectRatio,
    source_width: sourceWidth,
    source_height: sourceHeight,
    duration_sec: safeDur,
    segments_key: segmentsKey,
    shots:
      finalShots.length > 0
        ? finalShots
        : [
            {
              start_sec: 0,
              end_sec: safeDur,
              layout: "fit_blur",
              caption_placement: "bottom",
              reason: "no_face",
            },
          ],
    computed_at: computedAt,
  };
}

/**
 * Converts a normalized source rectangle to safe even pixel coordinates inside `[sourceW, sourceH]`.
 */
export function rectNormToPixelCrop(
  rect: SplitScreenRectNorm,
  sourceW: number,
  sourceH: number,
): { x: number; y: number; w: number; h: number } {
  const safeSrcW = Math.max(2, Math.floor(sourceW));
  const safeSrcH = Math.max(2, Math.floor(sourceH));
  const evenFloor = (v: number) => Math.max(2, Math.floor(v / 2) * 2);

  let w = evenFloor(clamp(rect.w, 0.05, 1) * safeSrcW);
  let h = evenFloor(clamp(rect.h, 0.05, 1) * safeSrcH);
  w = Math.min(w, evenFloor(safeSrcW));
  h = Math.min(h, evenFloor(safeSrcH));

  const maxX = Math.max(0, safeSrcW - w);
  const maxY = Math.max(0, safeSrcH - h);
  const x = Math.min(maxX, Math.max(0, Math.floor((clamp(rect.x, 0, 1) * safeSrcW) / 2) * 2));
  const y = Math.min(maxY, Math.max(0, Math.floor((clamp(rect.y, 0, 1) * safeSrcH) / 2) * 2));

  return { x, y, w, h };
}

/**
 * Finds the active shot for a 0-based clip-timeline timestamp.
 */
export function findShotAtClipTime(
  plan: SplitScreenPlan | null | undefined,
  clipTimeSec: number,
): SplitScreenShotPlan | null {
  if (!plan || !Array.isArray(plan.shots) || plan.shots.length === 0) {
    return null;
  }
  const t = Math.max(0, clipTimeSec);
  for (const shot of plan.shots) {
    if (t >= shot.start_sec - 1e-4 && t <= shot.end_sec + 1e-4) {
      return shot;
    }
  }
  return t < plan.shots[0]!.start_sec
    ? plan.shots[0]!
    : plan.shots[plan.shots.length - 1]!;
}

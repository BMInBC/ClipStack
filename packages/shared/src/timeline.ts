import type { AspectRatio, ExportResolution } from "./plans.js";
import type { ClipTitleOptions, ClipTitleSource } from "./clip-titles.js";
import type { SplitScreenPlan } from "./split-screen.js";
import type {
  ClipPlatformFit,
  PlatformPackagingVariant,
  TargetPlatform,
} from "./platforms.js";
import {
  type CutTransitionSetting,
  normalizeCutTransitions,
} from "./transition-review.js";
import {
  CLIP_CATEGORIES,
  type ClipCategory,
  type ClipSegment,
  type LayoutMode,
  type WordToken,
} from "./types.js";

export interface NormalizedCropBox {
  x: number;
  y: number;
  scale?: number;
}

export interface ReframeKeyframe {
  t_ms: number;
  x: number;
  y: number;
}

export type ClipScoreSource =
  | "judge"
  | "judge_partial_default"
  | "default_fallback";

export interface ClipViralityScore {
  /** Null when the clip was not genuinely scored by the Judge (default_fallback). */
  value: number | null;
  hook: number | null;
  completeness: number | null;
  payoff: number | null;
  relevance?: number | null;
  reason: string;
  judge_source?: ClipScoreSource;
  score_is_default?: boolean;
  defaulted_fields?: string[];
  raw_ratings?: {
    hook: unknown;
    standalone: unknown;
    payoff: unknown;
    relevance: unknown;
  };
}

export interface ClipPackagingData {
  title: string;
  description: string;
  hashtags: string[];
  platform?: TargetPlatform;
  by_platform?: Partial<Record<TargetPlatform, PlatformPackagingVariant>>;
  regenerations_used: number;
  updated_at: string;
}

export type LogoOverlayPosition =
  | "top_left"
  | "top_right"
  | "bottom_left"
  | "bottom_right";

export interface TimelineOverlay {
  type: "logo";
  r2_key: string;
  position: LogoOverlayPosition;
  scale: number;
  opacity: number;
}

export interface TimelineAudioSettings {
  volume: number;
  fade_in_ms: number;
  fade_out_ms: number;
}

export interface TimelineSourceRangeMs {
  start_ms: number;
  end_ms: number;
  start_word_idx?: number;
  end_word_idx?: number;
  manual_start?: boolean;
  manual_end?: boolean;
}

export interface TimelineWordToken {
  w: string;
  start_ms: number;
  end_ms: number;
}

export interface ClipReviewFlag {
  kind: "possible_misspeak" | "self_correction" | "internal_contradiction";
  excerpt: string;
  reason: string;
  suggested_cut: string;
}

export interface ClipEditData {
  source_range: TimelineSourceRangeMs;
  segments: TimelineSourceRangeMs[];
  original_source_range?: TimelineSourceRangeMs;
  original_segments?: TimelineSourceRangeMs[];
  output: {
    aspect: AspectRatio;
    resolution?: ExportResolution;
    layout_mode: LayoutMode;
  };
  reframe: {
    crops: Record<AspectRatio, NormalizedCropBox>;
    auto_track: boolean;
    moving_subject_track: boolean;
    keyframes: ReframeKeyframe[];
    split_screen_plan?: SplitScreenPlan | null;
  };
  captions: {
    style_id: string;
  };
  overlays: TimelineOverlay[];
  audio: TimelineAudioSettings;
  transitions?: CutTransitionSetting[];
  category?: ClipCategory | null;
  category_reason?: string | null;
  title_options?: ClipTitleOptions | null;
  title_edited?: boolean;
  title_source?: ClipTitleSource;
  score: ClipViralityScore | null;
  platform_fit?: ClipPlatformFit | null;
  packaging: ClipPackagingData | null;
  review_flags?: ClipReviewFlag[];
}

export interface TimelineClip {
  id: string;
  title: string;
  source_range: TimelineSourceRangeMs;
  segments: TimelineSourceRangeMs[];
  output: {
    aspect: AspectRatio;
    resolution?: ExportResolution;
    layout_mode: LayoutMode;
  };
  reframe: {
    crops: Record<AspectRatio, NormalizedCropBox>;
    auto_track: boolean;
    moving_subject_track: boolean;
    keyframes: ReframeKeyframe[];
    split_screen_plan?: SplitScreenPlan | null;
  };
  captions: {
    style_id: string;
    words: TimelineWordToken[];
  };
  overlays: TimelineOverlay[];
  audio: TimelineAudioSettings;
  transitions?: CutTransitionSetting[];
  category?: ClipCategory | null;
  category_reason?: string | null;
  title_options?: ClipTitleOptions | null;
  title_edited?: boolean;
  title_source?: ClipTitleSource;
  score: ClipViralityScore | null;
  platform_fit?: ClipPlatformFit | null;
  packaging: ClipPackagingData | null;
  review_flags?: ClipReviewFlag[];
}

export interface EditTimeline {
  version: "1.0";
  source: {
    original: string | null;
    proxy: string | null;
    fps: number;
    duration_ms: number;
    width: number;
    height: number;
  };
  clips: TimelineClip[];
}

export const DEFAULT_ASPECT_CROPS: Record<AspectRatio, NormalizedCropBox> = {
  "9:16": { x: 0.5, y: 0.5 },
  "1:1": { x: 0.5, y: 0.5 },
  "16:9": { x: 0.5, y: 0.5 },
};

function clamp01(val: number, fallback = 0.5): number {
  if (!Number.isFinite(val)) return fallback;
  return Math.min(1, Math.max(0, Number(val.toFixed(4))));
}

function toMs(sec: number): number {
  if (!Number.isFinite(sec)) return 0;
  return Math.max(0, Math.round(sec * 1000));
}

function cloneDefaultCrops(xFallback = 0.5): Record<AspectRatio, NormalizedCropBox> {
  const safeX = clamp01(xFallback, 0.5);
  return {
    "9:16": { x: safeX, y: 0.5 },
    "1:1": { x: safeX, y: 0.5 },
    "16:9": { x: 0.5, y: 0.5 },
  };
}

export function normalizeClipEditData(input: {
  raw?: Partial<ClipEditData> | null;
  startSec: number;
  endSec: number;
  segments?: ClipSegment[] | null;
  layoutMode?: LayoutMode;
  xOffsetRatio?: number;
  autoTrack?: boolean;
  captionPreset?: string;
}): ClipEditData {
  const raw = input.raw ?? {};
  const fallbackX = clamp01(input.xOffsetRatio ?? 0.5, 0.5);
  const segList =
    Array.isArray(input.segments) && input.segments.length > 0
      ? input.segments.map((s) => ({
          start_ms: toMs(s.start_sec),
          end_ms: Math.max(toMs(s.start_sec) + 200, toMs(s.end_sec)),
          ...(typeof s.start_word_idx === "number"
            ? { start_word_idx: s.start_word_idx }
            : {}),
          ...(typeof s.end_word_idx === "number"
            ? { end_word_idx: s.end_word_idx }
            : {}),
          ...(s.manual_start === true ? { manual_start: true } : {}),
          ...(s.manual_end === true ? { manual_end: true } : {}),
        }))
      : Array.isArray(raw.segments) && raw.segments.length > 0
        ? raw.segments.map((s) => ({
            start_ms: Math.max(0, Math.round(s.start_ms)),
            end_ms: Math.max(Math.round(s.start_ms) + 200, Math.round(s.end_ms)),
            ...(typeof s.start_word_idx === "number"
              ? { start_word_idx: s.start_word_idx }
              : {}),
            ...(typeof s.end_word_idx === "number"
              ? { end_word_idx: s.end_word_idx }
              : {}),
            ...(s.manual_start === true ? { manual_start: true } : {}),
            ...(s.manual_end === true ? { manual_end: true } : {}),
          }))
        : [
            {
              start_ms: toMs(input.startSec),
              end_ms: Math.max(toMs(input.startSec) + 200, toMs(input.endSec)),
            },
          ];

  const minStartMs = Math.min(...segList.map((s) => s.start_ms));
  const maxEndMs = Math.max(...segList.map((s) => s.end_ms));

  const originalSegments: TimelineSourceRangeMs[] =
    Array.isArray(raw.original_segments) && raw.original_segments.length > 0
      ? raw.original_segments.map((s) => ({
          start_ms: Math.max(0, Math.round(s.start_ms)),
          end_ms: Math.max(Math.round(s.start_ms) + 200, Math.round(s.end_ms)),
        }))
      : segList.map((s) => ({ ...s }));

  const originalSourceRange: TimelineSourceRangeMs =
    raw.original_source_range &&
    Number.isFinite(raw.original_source_range.start_ms) &&
    Number.isFinite(raw.original_source_range.end_ms) &&
    raw.original_source_range.end_ms > raw.original_source_range.start_ms
      ? {
          start_ms: Math.max(0, Math.round(raw.original_source_range.start_ms)),
          end_ms: Math.max(
            Math.round(raw.original_source_range.start_ms) + 200,
            Math.round(raw.original_source_range.end_ms),
          ),
        }
      : {
          start_ms: Math.min(...originalSegments.map((s) => s.start_ms)),
          end_ms: Math.max(...originalSegments.map((s) => s.end_ms)),
        };

  const crops = cloneDefaultCrops(fallbackX);
  if (raw.reframe?.crops) {
    for (const aspect of ["9:16", "1:1", "16:9"] as const) {
      const box = raw.reframe.crops[aspect];
      if (box) {
        crops[aspect] = {
          x: clamp01(box.x, fallbackX),
          y: clamp01(box.y, 0.5),
          ...(typeof box.scale === "number" ? { scale: box.scale } : {}),
        };
      }
    }
  }

  const aspect: AspectRatio =
    raw.output?.aspect === "1:1" || raw.output?.aspect === "16:9"
      ? raw.output.aspect
      : "9:16";

  const rawLayout = raw.output?.layout_mode ?? input.layoutMode;
  const layoutMode: LayoutMode =
    rawLayout === "fit_blur" || rawLayout === "split_screen"
      ? rawLayout
      : "crop_9_16";

  const validCategory =
    typeof raw.category === "string" &&
    (CLIP_CATEGORIES as readonly string[]).includes(raw.category)
      ? (raw.category as ClipCategory)
      : null;
  const validCategoryReason =
    typeof raw.category_reason === "string" && raw.category_reason.trim().length > 0
      ? raw.category_reason.trim().slice(0, 500)
      : null;

  return {
    source_range: {
      start_ms: minStartMs,
      end_ms: maxEndMs,
    },
    segments: segList,
    original_source_range: originalSourceRange,
    original_segments: originalSegments,
    output: {
      aspect,
      ...(raw.output?.resolution ? { resolution: raw.output.resolution } : {}),
      layout_mode: layoutMode,
    },
    reframe: {
      crops,
      auto_track:
        typeof raw.reframe?.auto_track === "boolean"
          ? raw.reframe.auto_track
          : Boolean(input.autoTrack ?? true),
      moving_subject_track: Boolean(raw.reframe?.moving_subject_track ?? false),
      keyframes: Array.isArray(raw.reframe?.keyframes)
        ? raw.reframe.keyframes.map((k) => ({
            t_ms: Math.max(0, Math.round(k.t_ms)),
            x: clamp01(k.x, 0.5),
            y: clamp01(k.y, 0.5),
          }))
        : [],
      ...(raw.reframe?.split_screen_plan
        ? { split_screen_plan: raw.reframe.split_screen_plan }
        : {}),
    },
    captions: {
      style_id:
        raw.captions?.style_id?.trim() ||
        input.captionPreset?.trim() ||
        "karaoke_lime",
    },
    overlays: Array.isArray(raw.overlays) ? raw.overlays : [],
    audio: {
      volume: typeof raw.audio?.volume === "number" ? raw.audio.volume : 1,
      fade_in_ms:
        typeof raw.audio?.fade_in_ms === "number" ? raw.audio.fade_in_ms : 20,
      fade_out_ms:
        typeof raw.audio?.fade_out_ms === "number" ? raw.audio.fade_out_ms : 20,
    },
    transitions: normalizeCutTransitions(raw.transitions, segList.length),
    ...(validCategory ? { category: validCategory } : {}),
    ...(validCategoryReason ? { category_reason: validCategoryReason } : {}),
    ...(raw.title_options ? { title_options: raw.title_options } : {}),
    ...(typeof raw.title_edited === "boolean"
      ? { title_edited: raw.title_edited }
      : {}),
    ...(raw.title_source === "ai_default" ||
    raw.title_source === "ai_selected" ||
    raw.title_source === "manual"
      ? { title_source: raw.title_source }
      : {}),
    score: raw.score ?? null,
    platform_fit: raw.platform_fit ?? null,
    packaging: raw.packaging ?? null,
    ...(Array.isArray(raw.review_flags) && raw.review_flags.length > 0
      ? { review_flags: raw.review_flags }
      : {}),
  };
}

export function updateClipRangeMs(
  editData: ClipEditData,
  startMs: number,
  endMs: number,
  segmentIndex = 0,
  manualFlags?: { manual_start?: boolean; manual_end?: boolean },
): ClipEditData {
  const safeStart = Math.max(0, Math.round(startMs));
  const safeEnd = Math.max(safeStart + 200, Math.round(endMs));
  const segments =
    editData.segments.length > 0
      ? editData.segments.map((s, idx) => {
          if (idx !== segmentIndex) return { ...s };
          const manualStart =
            manualFlags?.manual_start ??
            (s.manual_start === true || safeStart !== s.start_ms);
          const manualEnd =
            manualFlags?.manual_end ??
            (s.manual_end === true || safeEnd !== s.end_ms);
          return {
            start_ms: safeStart,
            end_ms: safeEnd,
            ...(manualStart ? { manual_start: true } : {}),
            ...(manualEnd ? { manual_end: true } : {}),
          };
        })
      : [
          {
            start_ms: safeStart,
            end_ms: safeEnd,
            ...(manualFlags?.manual_start ? { manual_start: true } : {}),
            ...(manualFlags?.manual_end ? { manual_end: true } : {}),
          },
        ];

  return {
    ...editData,
    segments,
    source_range: {
      start_ms: Math.min(...segments.map((s) => s.start_ms)),
      end_ms: Math.max(...segments.map((s) => s.end_ms)),
    },
  };
}

export function sliceWordsForTimeline(
  words: WordToken[],
  segments: TimelineSourceRangeMs[],
): TimelineWordToken[] {
  if (!Array.isArray(words) || words.length === 0 || segments.length === 0) {
    return [];
  }
  const result: TimelineWordToken[] = [];
  for (const seg of segments) {
    const segStartSec = seg.start_ms / 1000;
    const segEndSec = seg.end_ms / 1000;
    for (let i = 0; i < words.length; i++) {
      if (typeof seg.start_word_idx === "number" && i < seg.start_word_idx) continue;
      if (typeof seg.end_word_idx === "number" && i > seg.end_word_idx) continue;
      const token = words[i]!;
      if (token.e <= segStartSec || token.s >= segEndSec) continue;
      result.push({
        w: token.w,
        start_ms: Math.max(seg.start_ms, Math.round(token.s * 1000)),
        end_ms: Math.min(seg.end_ms, Math.round(token.e * 1000)),
      });
    }
  }
  return result;
}

export function buildProjectEditTimeline(input: {
  source: {
    original: string | null;
    proxy: string | null;
    fps: number;
    durationSec: number;
    width: number;
    height: number;
  };
  words?: WordToken[];
  clips: Array<{
    id: string;
    title: string;
    start_sec: number;
    end_sec: number;
    segments?: ClipSegment[];
    layout_mode: LayoutMode;
    crop_config?: { xOffsetRatio?: number; autoTrack?: boolean } | null;
    caption_preset: string;
    edit_data?: Partial<ClipEditData> | null;
  }>;
}): EditTimeline {
  const words = input.words ?? [];
  const timelineClips: TimelineClip[] = input.clips.map((clip) => {
    const edit = normalizeClipEditData({
      raw: clip.edit_data,
      startSec: clip.start_sec,
      endSec: clip.end_sec,
      segments: clip.segments,
      layoutMode: clip.layout_mode,
      xOffsetRatio: clip.crop_config?.xOffsetRatio,
      autoTrack: clip.crop_config?.autoTrack,
      captionPreset: clip.caption_preset,
    });

    return {
      id: clip.id,
      title: clip.title,
      source_range: edit.source_range,
      segments: edit.segments,
      output: edit.output,
      reframe: edit.reframe,
      captions: {
        style_id: edit.captions.style_id,
        words: sliceWordsForTimeline(words, edit.segments),
      },
      overlays: edit.overlays,
      audio: edit.audio,
      transitions: edit.transitions,
      ...(edit.category ? { category: edit.category } : {}),
      ...(edit.category_reason ? { category_reason: edit.category_reason } : {}),
      score: edit.score,
      platform_fit: edit.platform_fit ?? null,
      packaging: edit.packaging,
    };
  });

  return {
    version: "1.0",
    source: {
      original: input.source.original,
      proxy: input.source.proxy,
      fps: Number.isFinite(input.source.fps) && input.source.fps > 0 ? input.source.fps : 30,
      duration_ms: toMs(input.source.durationSec),
      width: input.source.width || 1920,
      height: input.source.height || 1080,
    },
    clips: timelineClips,
  };
}

function computeCaptionTextHash(
  words: WordToken[] | undefined,
  segments: ClipSegment[],
): string {
  if (!Array.isArray(words) || words.length === 0 || segments.length === 0) {
    return "";
  }
  let h = 2166136261; // FNV-1a 32-bit offset basis
  for (const seg of segments) {
    const startSec = seg.start_sec;
    const endSec = seg.end_sec;
    for (let i = 0; i < words.length; i++) {
      if (typeof seg.start_word_idx === "number" && i < seg.start_word_idx) continue;
      if (typeof seg.end_word_idx === "number" && i > seg.end_word_idx) continue;
      const t = words[i]!;
      if (t.e <= startSec || t.s >= endSec) continue;
      const text = t.w.trim();
      for (let c = 0; c < text.length; c++) {
        h ^= text.charCodeAt(c);
        h = Math.imul(h, 16777619);
      }
      h ^= 32; // word separator
      h = Math.imul(h, 16777619);
    }
    h ^= 124; // segment separator '|'
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * Deterministic signature of all render-affecting clip settings.
 * Stored on render completion so the studio UI can distinguish
 * "Download MP4" (exported & unchanged) from "Re-export" (edited since export).
 */
export function computeClipExportSignature(input: {
  segments: ClipSegment[];
  layout_mode: LayoutMode;
  aspect?: AspectRatio;
  resolution?: ExportResolution;
  crop?: NormalizedCropBox | null;
  auto_track?: boolean;
  moving_subject_track?: boolean;
  style_id?: string;
  transitions?: CutTransitionSetting[];
  words?: WordToken[];
}): string {
  const aspect: AspectRatio = input.aspect ?? "9:16";
  const segs = input.segments.map((s) => [toMs(s.start_sec), toMs(s.end_sec)]);
  const cropX = clamp01(input.crop?.x ?? 0.5, 0.5);
  const cropY = clamp01(input.crop?.y ?? 0.5, 0.5);
  const transitions = normalizeCutTransitions(input.transitions, segs.length).map(
    (t) => [t.cut_index, t.mode, t.crossfade_ms ?? 0],
  );
  const captionHash =
    input.words !== undefined
      ? computeCaptionTextHash(input.words, input.segments)
      : undefined;
  return JSON.stringify({
    v: 1,
    s: segs,
    l: input.layout_mode,
    a: aspect,
    r: input.resolution ?? "",
    c: [cropX, cropY],
    at: Boolean(input.auto_track),
    mt: Boolean(input.moving_subject_track),
    cs: (input.style_id ?? "karaoke_lime").trim(),
    tr: transitions,
    ...(captionHash !== undefined ? { tw: captionHash } : {}),
  });
}

/**
 * Returns true if a clip patch touches any setting that changes the rendered MP4.
 * Title-only renames and metadata updates return false.
 */
export function isClipPatchRenderAffecting(patch: {
  segments?: unknown;
  start_sec?: unknown;
  end_sec?: unknown;
  start_ms?: unknown;
  end_ms?: unknown;
  reset_boundaries?: boolean;
  layout_mode?: unknown;
  aspect_ratio?: unknown;
  resolution?: unknown;
  crop_config?: unknown;
  crop_by_aspect?: unknown;
  moving_subject_track?: unknown;
  caption_preset?: unknown;
  style_id?: unknown;
  transitions?: unknown;
}): boolean {
  return Boolean(
    patch.segments !== undefined ||
      patch.start_sec !== undefined ||
      patch.end_sec !== undefined ||
      patch.start_ms !== undefined ||
      patch.end_ms !== undefined ||
      patch.reset_boundaries === true ||
      patch.layout_mode !== undefined ||
      patch.aspect_ratio !== undefined ||
      patch.resolution !== undefined ||
      patch.crop_config !== undefined ||
      patch.crop_by_aspect !== undefined ||
      patch.moving_subject_track !== undefined ||
      patch.caption_preset !== undefined ||
      patch.style_id !== undefined ||
      patch.transitions !== undefined,
  );
}

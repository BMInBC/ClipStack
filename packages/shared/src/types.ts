import type {
  AspectRatio,
  ExportResolution,
  PlanTier,
  TeamRole,
} from "./plans.js";
import type {
  ClipEditData,
  EditTimeline,
  LogoOverlayPosition,
  TimelineClip,
} from "./timeline.js";

export type { AspectRatio, ExportResolution, PlanTier, TeamRole };

export const DEV_USER_ID = "00000000-0000-0000-0000-000000000001";

export const QUEUE_MEDIA_FAST = "media-fast";
export const QUEUE_MEDIA_RENDER = "media-render";

export const ALLOWED_VIDEO_MIME_TYPES = [
  "video/mp4",
  "video/quicktime",
  "video/x-matroska",
  "video/webm",
] as const;

export type AllowedVideoMimeType = (typeof ALLOWED_VIDEO_MIME_TYPES)[number];

export type ProjectLens =
  | "auto"
  | "actionable_tip"
  | "best_hook"
  | "contrarian_take"
  | "custom_prompt";

export const CLIP_CATEGORIES = [
  "hook",
  "advice",
  "contrarian",
  "story",
  "answer",
] as const;

export type ClipCategory = (typeof CLIP_CATEGORIES)[number];

export type ProjectStatus =
  | "uploading"
  | "ingesting"
  | "transcribing"
  | "analyzing"
  | "ready"
  | "failed";

export type LayoutMode = "crop_9_16" | "fit_blur" | "split_screen";

export type ClipStatus =
  | "draft"
  | "queued"
  | "rendering"
  | "completed"
  | "failed";

export type AssetPlatform =
  | "x_thread"
  | "linkedin"
  | "yt_shorts_desc"
  | "newsletter";

export type CaptionPresetId =
  | "karaoke_lime"
  | "clean_white"
  | "bold_amber"
  | "emerald_box"
  | "viral_pop"
  | "punch_pill"
  | "spotlight_box"
  | "slam_single"
  | "tall_cinema"
  | "whisper_lower"
  | "comic_burst"
  | "arcade_pop";

export interface BundledCaptionFont {
  /** Exact TrueType family name matched by both CSS @font-face and libass */
  family: string;
  label: string;
  fileName: string;
  weight: number;
  license: "OFL-1.1" | "Apache-2.0" | "DejaVu" | "Liberation";
  commercialUseAllowed: true;
  /** Approximate character width / fontSize ratio for overflow fit math */
  widthRatio: number;
}

export const BUNDLED_CAPTION_FONTS: readonly BundledCaptionFont[] = [
  {
    family: "Inter",
    label: "Inter",
    fileName: "Inter-Bold.ttf",
    weight: 700,
    license: "OFL-1.1",
    commercialUseAllowed: true,
    widthRatio: 0.56,
  },
  {
    family: "Geist",
    label: "Geist",
    fileName: "Geist-Bold.ttf",
    weight: 700,
    license: "OFL-1.1",
    commercialUseAllowed: true,
    widthRatio: 0.56,
  },
  {
    family: "Montserrat ExtraBold",
    label: "Montserrat ExtraBold",
    fileName: "Montserrat-ExtraBold.ttf",
    weight: 800,
    license: "OFL-1.1",
    commercialUseAllowed: true,
    widthRatio: 0.62,
  },
  {
    family: "Poppins",
    label: "Poppins Bold",
    fileName: "Poppins-Bold.ttf",
    weight: 700,
    license: "OFL-1.1",
    commercialUseAllowed: true,
    widthRatio: 0.58,
  },
  {
    family: "Anton",
    label: "Anton",
    fileName: "Anton-Regular.ttf",
    weight: 400,
    license: "OFL-1.1",
    commercialUseAllowed: true,
    widthRatio: 0.48,
  },
  {
    family: "Bebas Neue",
    label: "Bebas Neue",
    fileName: "BebasNeue-Regular.ttf",
    weight: 400,
    license: "OFL-1.1",
    commercialUseAllowed: true,
    widthRatio: 0.45,
  },
  {
    family: "Bangers",
    label: "Bangers",
    fileName: "Bangers-Regular.ttf",
    weight: 400,
    license: "OFL-1.1",
    commercialUseAllowed: true,
    widthRatio: 0.48,
  },
  {
    family: "Luckiest Guy",
    label: "Luckiest Guy",
    fileName: "LuckiestGuy-Regular.ttf",
    weight: 400,
    license: "Apache-2.0",
    commercialUseAllowed: true,
    widthRatio: 0.6,
  },
  {
    family: "DejaVu Sans",
    label: "DejaVu Sans",
    fileName: "DejaVuSans-Bold.ttf",
    weight: 700,
    license: "DejaVu",
    commercialUseAllowed: true,
    widthRatio: 0.58,
  },
  {
    family: "Liberation Sans",
    label: "Liberation Sans",
    fileName: "LiberationSans-Bold.ttf",
    weight: 700,
    license: "Liberation",
    commercialUseAllowed: true,
    widthRatio: 0.56,
  },
] as const;

export type TranscriptTimingGranularity = "word" | "segment" | "none";

export interface WordToken {
  w: string;
  s: number;
  e: number;
  startMs?: number;
  endMs?: number;
  speakerId?: string;
  confidence?: number;
  granularity?: "word" | "segment";
  /** True when post-transcription correction flagged this word as possibly misheard. */
  uncertain?: boolean;
  /** True when hidden from captions (preview, export, SRT) while keeping audio/video intact. */
  hidden?: boolean;
  /** Optional suggested fix shown for user review without modifying the spoken word. */
  suggestedCorrection?: string;
}

export interface BrandCaptionStyle {
  id: string;
  label: string;
  fontName: string;
  fontSize: number;
  primaryHex: string;
  secondaryHex: string;
  outlineHex: string;
  borderStyle: 1 | 3;
}

export interface BrandKit {
  fontName: string;
  fontSize: number;
  primaryHex: string;
  secondaryHex: string;
  outlineHex: string;
  marginV: number;
  wordsPerLine: number;
  voiceSamples: string[];
  logoR2Key?: string | null;
  logoPosition?: LogoOverlayPosition;
  logoScale?: number;
  logoOpacity?: number;
  customStyles?: BrandCaptionStyle[];
}

export const DEFAULT_BRAND_KIT: BrandKit = {
  fontName: "Inter",
  fontSize: 64,
  primaryHex: "#C8F542",
  secondaryHex: "#FFFFFF",
  outlineHex: "#000000",
  marginV: 340,
  wordsPerLine: 4,
  voiceSamples: [],
  logoR2Key: null,
  logoPosition: "top_right",
  logoScale: 0.14,
  logoOpacity: 0.9,
  customStyles: [],
};

export interface CaptionPresetConfig {
  id: CaptionPresetId;
  label: string;
  description: string;
  primaryHex: string;
  secondaryHex: string;
  outlineHex: string;
  outlineWidth: number;
  shadowDepth: number;
  bold: boolean;
  borderStyle: 1 | 3;
  uppercase?: boolean;
  lowercase?: boolean;
  popAnimation?: boolean;
  /** Optional bundled font family override for signature presets (existing 6 omit this to preserve Brand Kit inheritance). */
  fontName?: string;
  /** Relative font size multiplier vs base Brand Kit fontSize (default 1.0). */
  fontSizeScale?: number;
  /** Override words per line (e.g. 1 for one-big-word-at-a-time). */
  wordsPerLineOverride?: number;
  /** Optional boxed highlight background color behind the currently spoken word. */
  activeWordBoxHex?: string;
  /** Marks curated styles surfaced in the picker's "Recommended" section. */
  recommended?: boolean;
}

export const CAPTION_PRESETS: Record<CaptionPresetId, CaptionPresetConfig> = {
  karaoke_lime: {
    id: "karaoke_lime",
    label: "Karaoke Lime",
    description: "Electric lime active highlight with crisp dark outline",
    primaryHex: "#C8F542",
    secondaryHex: "#FFFFFF",
    outlineHex: "#000000",
    outlineWidth: 5,
    shadowDepth: 2,
    bold: true,
    borderStyle: 1,
    recommended: true,
  },
  spotlight_box: {
    id: "spotlight_box",
    label: "Spotlight Box",
    description: "Boxed coral highlight on the spoken word in Montserrat ExtraBold",
    primaryHex: "#FFFFFF",
    secondaryHex: "#FFFFFF",
    outlineHex: "#000000",
    outlineWidth: 4,
    shadowDepth: 2,
    bold: false,
    borderStyle: 1,
    uppercase: true,
    fontName: "Montserrat ExtraBold",
    fontSizeScale: 0.96,
    wordsPerLineOverride: 3,
    activeWordBoxHex: "#F2503F",
    recommended: true,
  },
  slam_single: {
    id: "slam_single",
    label: "Single Slam",
    description: "One giant Anton word at a time with bold outline and pop",
    primaryHex: "#FFD400",
    secondaryHex: "#FFFFFF",
    outlineHex: "#000000",
    outlineWidth: 7,
    shadowDepth: 3,
    bold: false,
    borderStyle: 1,
    uppercase: true,
    popAnimation: true,
    fontName: "Anton",
    fontSizeScale: 1.32,
    wordsPerLineOverride: 1,
    recommended: true,
  },
  tall_cinema: {
    id: "tall_cinema",
    label: "Tall Cinema",
    description: "Condensed Bebas Neue headlines with soft shadow and coral highlight",
    primaryHex: "#FF6B4A",
    secondaryHex: "#FFF8E7",
    outlineHex: "#000000",
    outlineWidth: 3,
    shadowDepth: 4,
    bold: false,
    borderStyle: 1,
    uppercase: true,
    fontName: "Bebas Neue",
    fontSizeScale: 1.22,
    wordsPerLineOverride: 4,
    recommended: true,
  },
  whisper_lower: {
    id: "whisper_lower",
    label: "Soft Lowercase",
    description: "Minimal lowercase Poppins with soft shadow and clean editorial contrast",
    primaryHex: "#FFFFFF",
    secondaryHex: "#CBD5E1",
    outlineHex: "#0F0F11",
    outlineWidth: 1,
    shadowDepth: 4,
    bold: true,
    borderStyle: 1,
    lowercase: true,
    fontName: "Poppins",
    fontSizeScale: 0.88,
    wordsPerLineOverride: 4,
    recommended: true,
  },
  clean_white: {
    id: "clean_white",
    label: "Clean Studio White",
    description: "Minimalist bright white with soft contrast highlight",
    primaryHex: "#FFFFFF",
    secondaryHex: "#CBD5E1",
    outlineHex: "#0A2A12",
    outlineWidth: 4,
    shadowDepth: 2,
    bold: true,
    borderStyle: 1,
  },
  bold_amber: {
    id: "bold_amber",
    label: "Creator Amber",
    description: "High-visibility amber karaoke pop for tutorials",
    primaryHex: "#FBBF24",
    secondaryHex: "#FFFFFF",
    outlineHex: "#000000",
    outlineWidth: 5,
    shadowDepth: 2,
    bold: true,
    borderStyle: 1,
  },
  emerald_box: {
    id: "emerald_box",
    label: "Forest Pill",
    description: "Lime text on deep forest opaque subtitle box",
    primaryHex: "#C8F542",
    secondaryHex: "#E3E8DC",
    outlineHex: "#0A2A12",
    outlineWidth: 8,
    shadowDepth: 0,
    bold: true,
    borderStyle: 3,
  },
  viral_pop: {
    id: "viral_pop",
    label: "Viral Pop",
    description: "Uppercase bounce-in captions with electric yellow highlight",
    primaryHex: "#FFE600",
    secondaryHex: "#FFFFFF",
    outlineHex: "#000000",
    outlineWidth: 7,
    shadowDepth: 3,
    bold: true,
    borderStyle: 1,
    uppercase: true,
    popAnimation: true,
  },
  punch_pill: {
    id: "punch_pill",
    label: "Punch Pill",
    description: "Animated uppercase pill box with high-contrast coral highlight",
    primaryHex: "#FF5A36",
    secondaryHex: "#FFFFFF",
    outlineHex: "#111111",
    outlineWidth: 10,
    shadowDepth: 0,
    bold: true,
    borderStyle: 3,
    uppercase: true,
    popAnimation: true,
  },
  comic_burst: {
    id: "comic_burst",
    label: "Comic Burst",
    description: "Punchy Bangers lettering with heavy black outline and bright yellow pop",
    primaryHex: "#FFE600",
    secondaryHex: "#FFFFFF",
    outlineHex: "#000000",
    outlineWidth: 7,
    shadowDepth: 4,
    bold: false,
    borderStyle: 1,
    uppercase: true,
    popAnimation: true,
    fontName: "Bangers",
    fontSizeScale: 1.2,
    wordsPerLineOverride: 3,
  },
  arcade_pop: {
    id: "arcade_pop",
    label: "Arcade Pop",
    description: "Playful Luckiest Guy display type with bold outline and lime pop",
    primaryHex: "#A3FF12",
    secondaryHex: "#FFFFFF",
    outlineHex: "#111111",
    outlineWidth: 7,
    shadowDepth: 4,
    bold: false,
    borderStyle: 1,
    uppercase: true,
    popAnimation: true,
    fontName: "Luckiest Guy",
    fontSizeScale: 1.04,
    wordsPerLineOverride: 2,
  },
};

export interface CropKeyframe {
  t: number;
  x: number;
}

export interface CropConfig {
  xOffsetRatio: number;
  autoTrack?: boolean;
}

export function interpolateTrackX(
  keyframes: CropKeyframe[] | null | undefined,
  t: number,
  fallbackX = 0.5,
): number {
  if (!keyframes || keyframes.length === 0) {
    return fallbackX;
  }
  const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
  if (keyframes.length === 1 || t <= keyframes[0]!.t) {
    return clamp01(keyframes[0]!.x);
  }
  const last = keyframes[keyframes.length - 1]!;
  if (t >= last.t) {
    return clamp01(last.x);
  }
  for (let i = 0; i < keyframes.length - 1; i++) {
    const a = keyframes[i]!;
    const b = keyframes[i + 1]!;
    if (t >= a.t && t <= b.t) {
      const span = b.t - a.t;
      if (span < 0.005 || Math.abs(b.x - a.x) < 0.004) {
        return t >= b.t ? clamp01(b.x) : clamp01(a.x);
      }
      const frac = (t - a.t) / span;
      return clamp01(a.x + (b.x - a.x) * frac);
    }
  }
  return clamp01(fallbackX);
}

export interface ClipSegment {
  start_sec: number;
  end_sec: number;
  start_word_idx?: number;
  end_word_idx?: number;
  /** True when the user explicitly set this segment's start (blocks auto snapping/repair). */
  manual_start?: boolean;
  /** True when the user explicitly set this segment's end (blocks auto snapping/repair). */
  manual_end?: boolean;
}

export type RemixMode = "mix" | "single" | "both";

export function normalizeClipSegments(
  startSec: number,
  endSec: number,
  segments?: ClipSegment[] | null,
): ClipSegment[] {
  if (Array.isArray(segments) && segments.length > 0) {
    const valid = segments
      .map((s) => ({
        start_sec: Number(s.start_sec),
        end_sec: Number(s.end_sec),
        ...(typeof s.start_word_idx === "number" &&
        Number.isInteger(s.start_word_idx) &&
        s.start_word_idx >= 0
          ? { start_word_idx: s.start_word_idx }
          : {}),
        ...(typeof s.end_word_idx === "number" &&
        Number.isInteger(s.end_word_idx) &&
        s.end_word_idx >= 0
          ? { end_word_idx: s.end_word_idx }
          : {}),
        ...(s.manual_start === true ? { manual_start: true } : {}),
        ...(s.manual_end === true ? { manual_end: true } : {}),
      }))
      .filter(
        (s) =>
          Number.isFinite(s.start_sec) &&
          Number.isFinite(s.end_sec) &&
          s.start_sec >= 0 &&
          s.end_sec > s.start_sec,
      );
    if (valid.length > 0) return valid;
  }
  const safeStart = Math.max(0, Number.isFinite(startSec) ? startSec : 0);
  const safeEnd = Math.max(
    safeStart + 0.5,
    Number.isFinite(endSec) ? endSec : safeStart + 0.5,
  );
  return [{ start_sec: safeStart, end_sec: safeEnd }];
}

export function getSegmentsTotalDuration(segments: ClipSegment[]): number {
  return segments.reduce(
    (sum, s) => sum + Math.max(0, s.end_sec - s.start_sec),
    0,
  );
}

export type ImportSourceKind = "direct_video" | "google_drive" | "dropbox";

export type ProjectSourceType = "upload" | "link" | "legacy_youtube";

export interface ProjectRecord {
  id: string;
  user_id: string;
  team_id?: string | null;
  title: string;
  source_type?: ProjectSourceType;
  source_url?: string | null;
  lens: ProjectLens;
  custom_prompt: string | null;
  status: ProjectStatus;
  source_r2_key: string | null;
  proxy_r2_key: string | null;
  audio_r2_key: string | null;
  duration_sec: number | null;
  fps?: number | null;
  width: number | null;
  height: number | null;
  error_message: string | null;
  face_track?: CropKeyframe[];
  analysis_credits_charged?: number;
  edit_timeline?: EditTimeline | null;
  media_purged_at: string | null;
  created_at: string;
}

export interface ClipRecord {
  id: string;
  project_id: string;
  title: string;
  hook_reason: string;
  start_sec: number;
  end_sec: number;
  segments: ClipSegment[];
  layout_mode: LayoutMode;
  crop_config: CropConfig;
  caption_preset: string;
  category?: ClipCategory | null;
  edit_data?: ClipEditData;
  status: ClipStatus;
  output_r2_key: string | null;
  srt_r2_key: string | null;
  created_at: string;
}

export interface WrittenAssetRecord {
  id: string;
  project_id: string;
  clip_id: string | null;
  platform: AssetPlatform;
  content_md: string;
  updated_at: string;
}

export type ProjectSseEvent =
  | {
      type: "project.status";
      projectId: string;
      status: ProjectStatus;
      percent?: number;
      stageLabel?: string;
      errorMessage?: string | null;
      runId?: string;
      reset?: boolean;
      timestamp: string;
    }
  | {
      type: "project.remixed";
      projectId: string;
      addedCount: number;
      timestamp: string;
    }
  | {
      type: "project.remix_failed";
      projectId: string;
      errorMessage: string;
      timestamp: string;
    }
  | {
      type: "clip.progress";
      projectId: string;
      clipId: string;
      status: ClipStatus;
      percent: number;
      errorMessage?: string;
      timestamp: string;
    }
  | {
      type: "clip.split_screen_plan";
      projectId: string;
      clipId: string;
      status: "computing" | "ready" | "failed";
      errorMessage?: string;
      timestamp: string;
    };

export interface IngestJobPayload {
  projectId: string;
  runId?: string;
}

export interface TrackFacesJobPayload {
  projectId: string;
}

export interface ComputeSplitScreenJobPayload {
  projectId: string;
  clipId: string;
  aspectRatio?: AspectRatio;
  force?: boolean;
}

export interface YoutubeImportJobPayload {
  projectId: string;
  url: string;
}

export interface LinkImportJobPayload {
  projectId: string;
  fetchUrl: string;
  displayUrl: string;
  sourceKind: ImportSourceKind;
  maxFileSizeBytes: number;
}

export interface TranscribeJobPayload {
  projectId: string;
  runId?: string;
}

export interface AnalyzeJobPayload {
  projectId: string;
  runId?: string;
}

export interface RemixJobPayload {
  projectId: string;
  prompt: string;
  mode: RemixMode;
  replaceExisting?: boolean;
}

export interface RenderJobPayload {
  projectId: string;
  clipId: string;
  exportEventId?: string;
  assContent?: string;
  resolution?: ExportResolution;
  aspectRatio?: AspectRatio;
  timelineClip?: TimelineClip;
}

export function renderCancelRedisKey(clipId: string, exportEventId?: string | null): string {
  return exportEventId
    ? `clipstack:render:cancel:${clipId}:${exportEventId}`
    : `clipstack:render:cancel:${clipId}`;
}

export const DEFAULT_FREE_MEDIA_RETENTION_DAYS = 30;

export interface CleanupExpiredMediaJobPayload {
  retentionDays?: number;
  batchSize?: number;
  dryRun?: boolean;
}

export function projectEventsChannel(projectId: string): string {
  return `project:${projectId}:events`;
}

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
  | "punch_pill";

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
  popAnimation?: boolean;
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
  assContent?: string;
  resolution?: ExportResolution;
  aspectRatio?: AspectRatio;
  timelineClip?: TimelineClip;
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

import {
  type AspectRatio,
  type BrandKit,
  computeClipExportSignature,
  type LayoutMode,
  normalizeClipSegments,
  type ClipEditData,
  type ClipSegment,
  type WordToken,
} from "@clipstack/shared";

export interface StudioClipPlayerInput {
  id: string;
  status: string;
  start_sec: number;
  end_sec: number;
  segments?: ClipSegment[] | null;
  layout_mode: LayoutMode;
  crop_config?: { xOffsetRatio?: number; autoTrack?: boolean } | null;
  caption_preset: string;
  edit_data?: ClipEditData | null;
  export_signature?: string | null;
  edited_since_export?: boolean;
  preview_url?: string | null;
  output_url?: string | null;
}

/**
 * Returns true if the clip has an exported file that no longer matches its
 * current edit state (framing, aspect, cuts, tracking, captions, transitions,
 * or transcript wording).
 */
export function isClipExportStale(
  clip: StudioClipPlayerInput | null | undefined,
  words: WordToken[],
  fallbackResolution: "720p" | "1080p" | "4k" = "1080p",
): boolean {
  if (!clip) return false;
  const hasExport = Boolean(clip.preview_url || clip.output_url);
  if (!hasExport) return false;
  if (clip.edited_since_export === true) return true;
  if (!clip.export_signature) return false;

  const segs = normalizeClipSegments(
    clip.start_sec,
    clip.end_sec,
    clip.segments,
  );
  const aspect: AspectRatio = clip.edit_data?.output?.aspect ?? "9:16";
  const resolution = clip.edit_data?.output?.resolution ?? fallbackResolution;
  const xRatio =
    clip.edit_data?.reframe?.crops?.[aspect]?.x ??
    clip.crop_config?.xOffsetRatio ??
    0.5;
  const sig = computeClipExportSignature({
    segments: segs,
    layout_mode: clip.layout_mode,
    aspect,
    resolution,
    crop: clip.edit_data?.reframe?.crops?.[aspect] ?? { x: xRatio, y: 0.5 },
    auto_track:
      clip.edit_data?.reframe?.auto_track ??
      clip.crop_config?.autoTrack ??
      true,
    moving_subject_track:
      clip.edit_data?.reframe?.moving_subject_track === true,
    style_id: clip.edit_data?.captions?.style_id ?? clip.caption_preset,
    transitions: clip.edit_data?.transitions,
    words,
  });
  return sig !== clip.export_signature;
}

/**
 * Chooses the default studio player mode for a clip:
 * - `"rendered"` ONLY when a fresh, up-to-date exported file exists.
 * - `"proxy"` for unexported clips AND for exported clips that have been edited
 *   since export (so the user immediately sees their live edits).
 */
export function resolveDefaultPlayerMode(
  clip: StudioClipPlayerInput | null | undefined,
  words: WordToken[],
  fallbackResolution: "720p" | "1080p" | "4k" = "1080p",
): "proxy" | "rendered" {
  if (!clip) return "proxy";
  if (
    clip.status === "completed" &&
    Boolean(clip.preview_url) &&
    !isClipExportStale(clip, words, fallbackResolution)
  ) {
    return "rendered";
  }
  return "proxy";
}

/**
 * Extracts a stable media identity (origin + pathname, stripping rotating
 * presigned query parameters like X-Amz-Signature) so project reloads keep
 * the browser's buffered video intact instead of re-downloading from byte 0.
 */
export function shouldPreserveStableMediaUrl(
  currentUrl: string | null | undefined,
  incomingUrl: string | null | undefined,
): boolean {
  if (!currentUrl || !incomingUrl) return false;
  if (currentUrl === incomingUrl) return true;
  try {
    const a = new URL(currentUrl);
    const b = new URL(incomingUrl);
    return a.origin === b.origin && a.pathname === b.pathname;
  } catch {
    return false;
  }
}

export interface PreviewCaptionVisualStyle {
  fontFamily: string;
  fontSizePx: number;
  bottomPct: number;
  backgroundColor?: string;
  textShadow?: string;
}

/**
 * Resolves a Brand Kit font name to a CSS `font-family` stack that always loads
 * the matching sans-serif font (never falling back to browser serif).
 */
export function getCaptionFontFamily(fontName?: string | null): string {
  const cleaned = (fontName || "Inter").trim();
  switch (cleaned) {
    case "Inter":
      return `var(--font-inter), "Inter", system-ui, sans-serif`;
    case "Geist":
      return `var(--font-geist-sans), "Geist", system-ui, sans-serif`;
    case "DejaVu Sans":
      return `"DejaVu Sans", var(--font-inter), Arial, sans-serif`;
    case "Liberation Sans":
      return `"Liberation Sans", Arial, sans-serif`;
    default:
      return `"${cleaned}", var(--font-inter), var(--font-urbanist), system-ui, sans-serif`;
  }
}

/**
 * Computes CSS caption styling for the live preview so it closely matches
 * FFmpeg's ASS renderer (`packages/shared/src/ass-generator.ts`).
 */
export function computePreviewCaptionStyle(params: {
  borderStyle: 1 | 3;
  outlineHex: string;
  outlineWidth?: number;
  shadowDepth?: number;
  brandKit: Pick<BrandKit, "fontName" | "fontSize" | "marginV">;
  aspect: AspectRatio;
  stageHeightPx?: number;
  allowFullScale?: boolean;
}): PreviewCaptionVisualStyle {
  const {
    borderStyle,
    outlineHex,
    outlineWidth = 5,
    shadowDepth = 2,
    brandKit,
    aspect,
    stageHeightPx = 380,
    allowFullScale = false,
  } = params;
  const playResY = aspect === "9:16" ? 1920 : 1080;
  const scaleFactor = playResY / 1920;
  const scaledAssFontSize = Math.max(
    24,
    Math.round((brandKit.fontSize || 64) * scaleFactor),
  );
  const scaledAssMarginV = Math.max(
    40,
    Math.round((brandKit.marginV || 340) * Math.min(1.5, scaleFactor)),
  );
  const cssScale = stageHeightPx / playResY;
  const rawFontPx = scaledAssFontSize * cssScale;
  const fontSizePx = allowFullScale
    ? Math.max(8, Number((rawFontPx * 0.92).toFixed(2)))
    : Math.max(12, Math.min(26, Math.round(rawFontPx * 1.15)));
  const bottomPct = Math.max(
    2,
    Math.min(75, (scaledAssMarginV / playResY) * 100),
  );

  const outline = outlineHex || "#000000";
  const o = allowFullScale
    ? Math.max(0.6, Number((outlineWidth * cssScale).toFixed(2)))
    : 2;
  const od = Number((o * 0.72).toFixed(2));
  const sh = allowFullScale
    ? Math.max(0.5, Number((shadowDepth * cssScale).toFixed(2)))
    : 3;

  const textShadow =
    borderStyle === 1
      ? [
          `0 ${o}px 0 ${outline}`,
          `0 -${o}px 0 ${outline}`,
          `${o}px 0 0 ${outline}`,
          `-${o}px 0 0 ${outline}`,
          `${od}px ${od}px 0 ${outline}`,
          `-${od}px ${od}px 0 ${outline}`,
          `${od}px -${od}px 0 ${outline}`,
          `-${od}px -${od}px 0 ${outline}`,
          ...(shadowDepth > 0
            ? [`0 ${sh}px ${Math.max(1, sh * 1.8).toFixed(1)}px rgba(0,0,0,0.6)`]
            : []),
        ].join(", ")
      : undefined;

  // Convert hex outlineHex to ~88% opacity box fill for ASS BorderStyle=3
  let backgroundColor: string | undefined;
  if (borderStyle === 3) {
    const clean = outline.replace(/^#/, "");
    if (/^[0-9a-fA-F]{6}$/.test(clean)) {
      const r = Number.parseInt(clean.slice(0, 2), 16);
      const g = Number.parseInt(clean.slice(2, 4), 16);
      const b = Number.parseInt(clean.slice(4, 6), 16);
      backgroundColor = `rgba(${r}, ${g}, ${b}, 0.88)`;
    } else {
      backgroundColor = "rgba(10, 10, 10, 0.88)";
    }
  }

  return {
    fontFamily: getCaptionFontFamily(brandKit.fontName),
    fontSizePx,
    bottomPct,
    backgroundColor,
    textShadow,
  };
}

export const VIDEO_MAX_AUTO_RETRIES = 3;
export const VIDEO_RETRY_BASE_DELAY_MS = 1500;

export interface VideoRetryDecision {
  shouldRetry: boolean;
  nextAttempt: number;
  delayMs: number;
}

/**
 * Pure exponential-backoff decision for video element load failures.
 * Caps automatic retries at `maxRetries` (default 3: 1.5s, 3s, 6s) so an
 * unreachable storage host never triggers a tight request loop.
 */
export function getNextVideoRetryDecision(
  attemptsSoFar: number,
  maxRetries = VIDEO_MAX_AUTO_RETRIES,
  baseDelayMs = VIDEO_RETRY_BASE_DELAY_MS,
): VideoRetryDecision {
  if (attemptsSoFar >= maxRetries) {
    return {
      shouldRetry: false,
      nextAttempt: attemptsSoFar,
      delayMs: 0,
    };
  }
  return {
    shouldRetry: true,
    nextAttempt: attemptsSoFar + 1,
    delayMs: baseDelayMs * 2 ** attemptsSoFar,
  };
}

import type { SplitScreenShotPlan } from "./split-screen.js";
import {
  type BrandKit,
  CAPTION_PRESETS,
  type CaptionPresetId,
  type ClipSegment,
  DEFAULT_BRAND_KIT,
  normalizeClipSegments,
  type WordToken,
} from "./types.js";

/**
 * Converts a standard RGB hex color (#RRGGBB) and optional alpha (00 opaque -> FF transparent)
 * to ASS format (&HAABBGGRR).
 */
export function hexToAssColor(hex: string, alphaHex = "00"): string {
  const cleaned = hex.replace(/^#/, "").trim();
  if (!/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    throw new Error(`Invalid hex color: ${hex}`);
  }
  const rr = cleaned.slice(0, 2).toUpperCase();
  const gg = cleaned.slice(2, 4).toUpperCase();
  const bb = cleaned.slice(4, 6).toUpperCase();
  const aa = alphaHex.replace(/^0x/i, "").padStart(2, "0").slice(0, 2).toUpperCase();
  return `&H${aa}${bb}${gg}${rr}`;
}

/**
 * Formats seconds into ASS timestamp format H:MM:SS.CC (centiseconds).
 */
export function formatAssTimestamp(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const totalCentiseconds = Math.round(clamped * 100);
  const cs = totalCentiseconds % 100;
  const totalSeconds = Math.floor(totalCentiseconds / 100);
  const s = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const m = totalMinutes % 60;
  const h = Math.floor(totalMinutes / 60);

  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

/**
 * Escapes characters with special meaning in ASS dialogue text.
 */
export function escapeAssText(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/\{/g, "\\{")
    .replace(/\}/g, "\\}")
    .replace(/\r?\n/g, " ")
    .trim();
}

/**
 * Slices word tokens overlapping [clipStartSec, clipEndSec] and rebases timestamps to 0.000.
 */
export function sliceAndRebaseWords(
  words: WordToken[],
  clipStartSec: number,
  clipEndSec: number,
  options?: { startWordIdx?: number; endWordIdx?: number },
): WordToken[] {
  const clipDuration = Math.max(0, clipEndSec - clipStartSec);
  const rebased: WordToken[] = [];

  for (let i = 0; i < words.length; i++) {
    if (typeof options?.startWordIdx === "number" && i < options.startWordIdx) {
      continue;
    }
    if (typeof options?.endWordIdx === "number" && i > options.endWordIdx) {
      continue;
    }
    const token = words[i]!;
    if (token.hidden) {
      continue;
    }
    if (token.e <= clipStartSec || token.s >= clipEndSec) {
      continue;
    }
    const start = Math.max(0, Number((token.s - clipStartSec).toFixed(3)));
    const end = Math.min(clipDuration, Number((token.e - clipStartSec).toFixed(3)));
    if (end <= start) {
      continue;
    }
    const cleanedWord = token.w.trim();
    if (!cleanedWord) {
      continue;
    }
    rebased.push({ w: cleanedWord, s: start, e: end });
  }

  return rebased;
}

/**
 * Slices and rebases words across an ordered list of non-contiguous clip segments
 * onto a single continuous timeline starting at 0.000.
 */
export function sliceAndRebaseWordsForSegments(
  words: WordToken[],
  segments: ClipSegment[],
): WordToken[] {
  const rebased: WordToken[] = [];
  let offsetSec = 0;

  for (const seg of segments) {
    const segDur = Math.max(0, seg.end_sec - seg.start_sec);
    if (segDur <= 0) continue;

    const sliced = sliceAndRebaseWords(words, seg.start_sec, seg.end_sec, {
      startWordIdx: seg.start_word_idx,
      endWordIdx: seg.end_word_idx,
    });
    for (const token of sliced) {
      rebased.push({
        w: token.w,
        s: Number((offsetSec + token.s).toFixed(3)),
        e: Number((offsetSec + token.e).toFixed(3)),
      });
    }
    offsetSec = Number((offsetSec + segDur).toFixed(3));
  }

  return rebased;
}

export interface GenerateAssOptions {
  words: WordToken[];
  clipStartSec: number;
  clipEndSec: number;
  segments?: ClipSegment[];
  brandKit?: Partial<BrandKit>;
  captionPreset?: string;
  playResX?: number;
  playResY?: number;
  /** Shifts caption timestamps in seconds (negative = earlier to offset audio/ASR onset lag). */
  timingOffsetSec?: number;
  /** Optional per-shot Split Screen caption placement hints so captions stay off faces. */
  splitScreenShots?: SplitScreenShotPlan[];
}

/**
 * Generates an Advanced SubStation Alpha (.ass) file with word-level karaoke (\k) tags,
 * inter-word gap tracking, and safe-zone positioning for 9:16 vertical video (1080x1920).
 */
export function generateAssCaptions(options: GenerateAssOptions): string {
  const {
    words,
    clipStartSec,
    clipEndSec,
    segments,
    brandKit,
    captionPreset = "karaoke_lime",
    playResX = 1080,
    playResY = 1920,
    timingOffsetSec = 0,
    splitScreenShots,
  } = options;

  const mergedKit: BrandKit = {
    ...DEFAULT_BRAND_KIT,
    ...brandKit,
  };

  const customStyle = mergedKit.customStyles?.find((s) => s.id === captionPreset);
  const presetKey = (
    captionPreset in CAPTION_PRESETS ? captionPreset : "karaoke_lime"
  ) as CaptionPresetId;
  const preset = CAPTION_PRESETS[presetKey];

  // Resolve colors & typography:
  // 1) Matched Brand Kit custom style (via style_id),
  // 2) Default karaoke_lime inherits Brand Kit palette,
  // 3) Otherwise built-in preset palette.
  const fontName = customStyle?.fontName || mergedKit.fontName;
  const baseFontSize = customStyle?.fontSize || mergedKit.fontSize;
  const scaleFactor = playResY / 1920;
  const scaledFontSize = Math.max(24, Math.round(baseFontSize * scaleFactor));
  const scaledMarginV = Math.max(
    40,
    Math.round(mergedKit.marginV * Math.min(1.5, scaleFactor)),
  );
  const borderStyle = customStyle?.borderStyle ?? preset.borderStyle;

  const primaryHex =
    customStyle?.primaryHex ??
    (presetKey === "karaoke_lime" ? mergedKit.primaryHex : preset.primaryHex);
  const secondaryHex =
    customStyle?.secondaryHex ??
    (presetKey === "karaoke_lime" ? mergedKit.secondaryHex : preset.secondaryHex);
  const outlineHex =
    customStyle?.outlineHex ??
    (presetKey === "karaoke_lime" ? mergedKit.outlineHex : preset.outlineHex);

  // In ASS karaoke (\k), SecondaryColour is the color BEFORE the syllable is sung,
  // and PrimaryColour is the color AFTER/AS the syllable is highlighted.
  const primaryColor = hexToAssColor(primaryHex, "00");
  const secondaryColor = hexToAssColor(secondaryHex, "00");
  const outlineColor = hexToAssColor(outlineHex, borderStyle === 3 ? "28" : "00");
  const backColor = hexToAssColor("#000000", "80");

  const normalizedSegments = normalizeClipSegments(
    clipStartSec,
    clipEndSec,
    segments,
  );
  const rebased = sliceAndRebaseWordsForSegments(words, normalizedSegments);
  const totalClipDur = normalizedSegments.reduce(
    (acc, seg) => acc + Math.max(0, seg.end_sec - seg.start_sec),
    0,
  );
  const shiftedRebased =
    timingOffsetSec !== 0
      ? rebased.map((token) => {
          const s = Math.max(0, Number((token.s + timingOffsetSec).toFixed(3)));
          const e = Math.min(
            totalClipDur,
            Math.max(s + 0.02, Number((token.e + timingOffsetSec).toFixed(3))),
          );
          return { ...token, s, e };
        })
      : rebased;
  const wordsPerLine = Math.max(1, Math.min(10, mergedKit.wordsPerLine || 4));

  const lines: WordToken[][] = [];
  for (let i = 0; i < shiftedRebased.length; i += wordsPerLine) {
    lines.push(shiftedRebased.slice(i, i + wordsPerLine));
  }

  const topMarginV = Math.max(40, Math.round(playResY * 0.08));
  const useShotPlacements =
    Array.isArray(splitScreenShots) && splitScreenShots.length > 0;

  const extraStyles = useShotPlacements
    ? [
        `Style: CenterSeam,${fontName},${scaledFontSize},${primaryColor},${secondaryColor},${outlineColor},${backColor},${preset.bold ? -1 : 0},0,0,0,100,100,0,0,${borderStyle},${preset.outlineWidth},${preset.shadowDepth},5,72,72,0,1`,
        `Style: TopSafe,${fontName},${scaledFontSize},${primaryColor},${secondaryColor},${outlineColor},${backColor},${preset.bold ? -1 : 0},0,0,0,100,100,0,0,${borderStyle},${preset.outlineWidth},${preset.shadowDepth},8,72,72,${topMarginV},1`,
      ]
    : [];

  const header = [
    "[Script Info]",
    "; Script generated by ClipStack",
    "ScriptType: v4.00+",
    "WrapStyle: 2",
    "ScaledBorderAndShadow: yes",
    `PlayResX: ${playResX}`,
    `PlayResY: ${playResY}`,
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Default,${fontName},${scaledFontSize},${primaryColor},${secondaryColor},${outlineColor},${backColor},${preset.bold ? -1 : 0},0,0,0,100,100,0,0,${borderStyle},${preset.outlineWidth},${preset.shadowDepth},2,72,72,${scaledMarginV},1`,
    ...extraStyles,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];

  const events: string[] = [];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const lineWords = lines[lineIdx]!;
    const firstWord = lineWords[0];
    const lastWord = lineWords[lineWords.length - 1];
    if (!firstWord || !lastWord) continue;

    const nextFirstWord = lines[lineIdx + 1]?.[0];
    const lineStart = firstWord.s;
    const rawLineEnd = lastWord.e;
    const lineEnd =
      nextFirstWord && nextFirstWord.s > lineStart
        ? Math.min(rawLineEnd, nextFirstWord.s)
        : rawLineEnd;

    let cursorCs = Math.round(lineStart * 100);
    const segments: string[] = [];
    if (preset.popAnimation && !customStyle) {
      // Snappy scale bounce-in for viral short-form captions
      segments.push("{\\fscx86\\fscy86\\t(0,90,\\fscx108\\fscy108)\\t(90,175,\\fscx100\\fscy100)}");
    }

    for (let idx = 0; idx < lineWords.length; idx++) {
      const word = lineWords[idx];
      if (!word) continue;

      const wordStartCs = Math.round(word.s * 100);
      const wordEndCs = Math.max(wordStartCs + 1, Math.round(word.e * 100));

      const gapCs = Math.max(0, wordStartCs - cursorCs);
      if (gapCs > 0) {
        segments.push(`{\\k${gapCs}}`);
        cursorCs += gapCs;
      }

      const wordDurCs = Math.max(1, wordEndCs - cursorCs);
      const suffix = idx < lineWords.length - 1 ? " " : "";
      const renderedWord =
        preset.uppercase && !customStyle ? word.w.toUpperCase() : word.w;
      segments.push(`{\\k${wordDurCs}}${escapeAssText(renderedWord)}${suffix}`);

      cursorCs += wordDurCs;
    }

    let lineStyle = "Default";
    if (useShotPlacements && splitScreenShots) {
      const midSec = (lineStart + lineEnd) / 2;
      const matchShot =
        splitScreenShots.find(
          (s) => midSec >= s.start_sec - 1e-4 && midSec <= s.end_sec + 1e-4,
        ) ??
        (midSec < splitScreenShots[0]!.start_sec
          ? splitScreenShots[0]!
          : splitScreenShots[splitScreenShots.length - 1]!);
      if (matchShot.caption_placement === "seam") {
        lineStyle = "CenterSeam";
      } else if (matchShot.caption_placement === "top") {
        lineStyle = "TopSafe";
      }
    }

    events.push(
      `Dialogue: 0,${formatAssTimestamp(lineStart)},${formatAssTimestamp(lineEnd)},${lineStyle},,0,0,0,,${segments.join("")}`,
    );
  }

  return [...header, ...events, ""].join("\n");
}

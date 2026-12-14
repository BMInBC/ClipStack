import { sliceAndRebaseWordsForSegments } from "./ass-generator.js";
import {
  type ClipSegment,
  normalizeClipSegments,
  type WordToken,
} from "./types.js";

/**
 * Formats seconds into SubRip (.srt) timestamp format HH:MM:SS,mmm.
 */
export function formatSrtTimestamp(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const totalMs = Math.round(clamped * 1000);
  const ms = totalMs % 1000;
  const totalSeconds = Math.floor(totalMs / 1000);
  const s = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const m = totalMinutes % 60;
  const h = Math.floor(totalMinutes / 60);

  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

export interface GenerateSrtOptions {
  words: WordToken[];
  clipStartSec: number;
  clipEndSec: number;
  segments?: ClipSegment[];
  wordsPerLine?: number;
}

/**
 * Generates standard SubRip (.srt) captions sliced and rebased to 0.000.
 */
export function generateSrtCaptions(options: GenerateSrtOptions): string {
  const {
    words,
    clipStartSec,
    clipEndSec,
    segments,
    wordsPerLine = 5,
  } = options;
  const normalizedSegments = normalizeClipSegments(
    clipStartSec,
    clipEndSec,
    segments,
  );
  const rebased = sliceAndRebaseWordsForSegments(words, normalizedSegments);
  const chunkSize = Math.max(1, Math.min(12, wordsPerLine));

  const blocks: string[] = [];
  let cueIndex = 1;

  for (let i = 0; i < rebased.length; i += chunkSize) {
    const chunk = rebased.slice(i, i + chunkSize);
    const first = chunk[0];
    const last = chunk[chunk.length - 1];
    if (!first || !last) continue;

    const text = chunk.map((w) => w.w).join(" ");
    blocks.push(
      `${cueIndex}\n${formatSrtTimestamp(first.s)} --> ${formatSrtTimestamp(last.e)}\n${text}`,
    );
    cueIndex += 1;
  }

  return blocks.length > 0 ? `${blocks.join("\n\n")}\n` : "";
}

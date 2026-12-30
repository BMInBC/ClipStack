import type { ClipSegment, WordToken } from "./types.js";

export type TranscriptEditOp =
  | {
      kind: "merge";
      startIdx: number;
      endIdx: number;
      mergedStartSec: number;
      mergedEndSec: number;
    }
  | {
      kind: "split";
      idx: number;
      addedCount: number;
    };

export interface WordEditResult {
  words: WordToken[];
  editOp?: TranscriptEditOp;
  changed: boolean;
}

const MIN_WORD_DURATION_SEC = 0.02;

function round3(n: number): number {
  return Number(n.toFixed(3));
}

/**
 * Replaces a single word's text without altering its timing or index.
 */
export function renameWordToken(
  words: WordToken[],
  idx: number,
  rawText: string,
): WordEditResult {
  const existing = words[idx];
  const trimmed = rawText.trim();
  if (!existing || trimmed.length === 0 || trimmed === existing.w) {
    return { words, changed: false };
  }
  const next = words.map((token, i) => {
    if (i !== idx) return token;
    const updated: WordToken = {
      ...token,
      w: trimmed,
    };
    delete updated.uncertain;
    delete updated.suggestedCorrection;
    return updated;
  });
  return { words: next, changed: true };
}

/**
 * Merges two or more neighboring words `[startIdx..endIdx]` into a single word,
 * preserving the first word's start time (`s`) and the last word's end time (`e`).
 */
export function mergeWordRange(
  words: WordToken[],
  rawStartIdx: number,
  rawEndIdx: number,
  replacementText: string,
): WordEditResult {
  const startIdx = Math.min(rawStartIdx, rawEndIdx);
  const endIdx = Math.max(rawStartIdx, rawEndIdx);
  const trimmed = replacementText.trim();
  if (
    startIdx < 0 ||
    endIdx >= words.length ||
    endIdx <= startIdx ||
    trimmed.length === 0
  ) {
    return { words, changed: false };
  }

  const slice = words.slice(startIdx, endIdx + 1);
  const first = slice[0]!;
  const last = slice[slice.length - 1]!;
  const mergedStartSec = round3(Math.max(0, first.s));
  const mergedEndSec = round3(
    Math.max(mergedStartSec + MIN_WORD_DURATION_SEC, last.e),
  );
  const allHidden = slice.every((w) => w.hidden === true);

  const mergedToken: WordToken = {
    w: trimmed,
    s: mergedStartSec,
    e: mergedEndSec,
    startMs: Math.round(mergedStartSec * 1000),
    endMs: Math.round(mergedEndSec * 1000),
    ...(first.speakerId !== undefined ? { speakerId: first.speakerId } : {}),
    ...(first.confidence !== undefined ? { confidence: first.confidence } : {}),
    ...(first.granularity !== undefined
      ? { granularity: first.granularity }
      : {}),
    ...(allHidden ? { hidden: true } : {}),
  };

  const next = [
    ...words.slice(0, startIdx),
    mergedToken,
    ...words.slice(endIdx + 1),
  ];

  return {
    words: next,
    changed: true,
    editOp: {
      kind: "merge",
      startIdx,
      endIdx,
      mergedStartSec,
      mergedEndSec,
    },
  };
}

/**
 * Splits a single word at `idx` into 2+ words, distributing `[s, e]`
 * proportionally by character count while keeping valid monotonic timestamps.
 */
export function splitWordToken(
  words: WordToken[],
  idx: number,
  rawPartsOrText: string | string[],
): WordEditResult {
  const existing = words[idx];
  if (!existing) {
    return { words, changed: false };
  }
  const parts = (
    Array.isArray(rawPartsOrText)
      ? rawPartsOrText
      : rawPartsOrText.trim().split(/\s+/)
  )
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  if (parts.length < 2) {
    return { words, changed: false };
  }

  const origStart = round3(Math.max(0, existing.s));
  const minTotalSpan = parts.length * MIN_WORD_DURATION_SEC;
  const origEnd = round3(Math.max(origStart + minTotalSpan, existing.e));
  const totalSpan = origEnd - origStart;
  const totalChars = parts.reduce((sum, p) => sum + Math.max(1, p.length), 0);

  const splitTokens: WordToken[] = [];
  let cursor = origStart;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const isLast = i === parts.length - 1;
    const remainingParts = parts.length - i - 1;
    const rawShare = (Math.max(1, part.length) / totalChars) * totalSpan;
    const maxEnd = round3(origEnd - remainingParts * MIN_WORD_DURATION_SEC);
    const nextEnd = isLast
      ? origEnd
      : round3(
          Math.min(
            maxEnd,
            Math.max(cursor + MIN_WORD_DURATION_SEC, cursor + rawShare),
          ),
        );
    const s = round3(cursor);
    const e = round3(Math.max(s + MIN_WORD_DURATION_SEC, nextEnd));
    splitTokens.push({
      w: part,
      s,
      e,
      startMs: Math.round(s * 1000),
      endMs: Math.round(e * 1000),
      ...(existing.speakerId !== undefined
        ? { speakerId: existing.speakerId }
        : {}),
      ...(existing.confidence !== undefined
        ? { confidence: existing.confidence }
        : {}),
      ...(existing.granularity !== undefined
        ? { granularity: existing.granularity }
        : {}),
      ...(existing.hidden ? { hidden: true } : {}),
    });
    cursor = e;
  }

  const next = [
    ...words.slice(0, idx),
    ...splitTokens,
    ...words.slice(idx + 1),
  ];

  return {
    words: next,
    changed: true,
    editOp: {
      kind: "split",
      idx,
      addedCount: parts.length - 1,
    },
  };
}

/**
 * Toggles (or sets) `hidden` on one or more words `[startIdx..endIdx]`.
 * Hidden words are omitted from preview captions, ASS export, and SRT export,
 * while keeping audio/video and word timestamps completely unchanged.
 */
export function setWordRangeHidden(
  words: WordToken[],
  rawStartIdx: number,
  rawEndIdx: number,
  hidden?: boolean,
): WordEditResult {
  const startIdx = Math.min(rawStartIdx, rawEndIdx);
  const endIdx = Math.max(rawStartIdx, rawEndIdx);
  if (startIdx < 0 || endIdx >= words.length) {
    return { words, changed: false };
  }

  const targetHidden =
    typeof hidden === "boolean"
      ? hidden
      : words.slice(startIdx, endIdx + 1).some((w) => !w.hidden);

  let anyChanged = false;
  const next = words.map((token, i) => {
    if (i < startIdx || i > endIdx) return token;
    const currentlyHidden = Boolean(token.hidden);
    if (currentlyHidden === targetHidden) return token;
    anyChanged = true;
    if (targetHidden) {
      return { ...token, hidden: true };
    }
    const copy = { ...token };
    delete copy.hidden;
    return copy;
  });

  return { words: anyChanged ? next : words, changed: anyChanged };
}

/**
 * Remaps a clip's segment boundaries (`start_word_idx`, `end_word_idx`, and
 * `start_sec` / `end_sec`) when words are merged or split so cut boundaries
 * remain valid and never slice through a merged word.
 */
export function remapClipSegmentsForWordEdit(
  segments: ClipSegment[],
  editOp: TranscriptEditOp,
): { segments: ClipSegment[]; changed: boolean } {
  let changed = false;

  const nextSegments = segments.map((seg) => {
    const next: ClipSegment = { ...seg };

    if (editOp.kind === "merge") {
      const { startIdx, endIdx, mergedStartSec, mergedEndSec } = editOp;
      const delta = endIdx - startIdx;

      if (typeof next.start_word_idx === "number") {
        if (next.start_word_idx >= startIdx && next.start_word_idx <= endIdx) {
          if (next.start_word_idx !== startIdx) {
            next.start_word_idx = startIdx;
            changed = true;
          }
          if (next.start_sec > mergedStartSec) {
            next.start_sec = round3(mergedStartSec);
            changed = true;
          }
        } else if (next.start_word_idx > endIdx) {
          next.start_word_idx = next.start_word_idx - delta;
          changed = true;
        }
      } else if (
        mergedStartSec < next.start_sec &&
        mergedEndSec > next.start_sec
      ) {
        next.start_sec = round3(mergedStartSec);
        changed = true;
      }

      if (typeof next.end_word_idx === "number") {
        if (next.end_word_idx >= startIdx && next.end_word_idx <= endIdx) {
          if (next.end_word_idx !== startIdx) {
            next.end_word_idx = startIdx;
            changed = true;
          }
          if (next.end_sec < mergedEndSec) {
            next.end_sec = round3(mergedEndSec);
            changed = true;
          }
        } else if (next.end_word_idx > endIdx) {
          next.end_word_idx = next.end_word_idx - delta;
          changed = true;
        }
      } else if (
        mergedStartSec < next.end_sec &&
        mergedEndSec > next.end_sec
      ) {
        next.end_sec = round3(mergedEndSec);
        changed = true;
      }
    } else if (editOp.kind === "split") {
      const { idx, addedCount } = editOp;
      if (typeof next.start_word_idx === "number" && next.start_word_idx > idx) {
        next.start_word_idx = next.start_word_idx + addedCount;
        changed = true;
      }
      if (typeof next.end_word_idx === "number" && next.end_word_idx >= idx) {
        next.end_word_idx = next.end_word_idx + addedCount;
        changed = true;
      }
    }

    if (
      typeof next.start_word_idx === "number" &&
      typeof next.end_word_idx === "number" &&
      next.end_word_idx < next.start_word_idx
    ) {
      next.end_word_idx = next.start_word_idx;
      changed = true;
    }
    if (next.end_sec <= next.start_sec) {
      next.end_sec = round3(next.start_sec + MIN_WORD_DURATION_SEC);
      changed = true;
    }

    return next;
  });

  return { segments: changed ? nextSegments : segments, changed };
}

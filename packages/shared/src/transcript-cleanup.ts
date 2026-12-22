import type { ClipSegment, WordToken } from "./types.js";

export const FILLER_WORD_SET: ReadonlySet<string> = new Set([
  "um",
  "uh",
  "uhh",
  "umm",
  "erm",
  "er",
  "ah",
  "ahh",
  "hmm",
  "hm",
  "mhm",
  "mm",
]);

export function normalizeTranscriptToken(word: string): string {
  return word
    .toLowerCase()
    .replace(/^[^a-z0-9'-]+|[^a-z0-9'-]+$/gi, "");
}

export function isFillerWord(word: string): boolean {
  const normalized = normalizeTranscriptToken(word);
  return normalized.length > 0 && FILLER_WORD_SET.has(normalized);
}

export interface TranscriptMatch {
  startIndex: number;
  endIndex: number;
}

export function findTranscriptMatches(
  words: WordToken[],
  query: string,
): TranscriptMatch[] {
  const queryTokens = query
    .trim()
    .split(/\s+/)
    .map((part) => normalizeTranscriptToken(part))
    .filter((part) => part.length > 0);

  if (queryTokens.length === 0 || words.length === 0) {
    return [];
  }

  const matches: TranscriptMatch[] = [];

  if (queryTokens.length === 1) {
    const needle = queryTokens[0]!;
    for (let i = 0; i < words.length; i += 1) {
      if (normalizeTranscriptToken(words[i]!.w).includes(needle)) {
        matches.push({ startIndex: i, endIndex: i });
      }
    }
    return matches;
  }

  const lastOffset = queryTokens.length - 1;
  for (let i = 0; i <= words.length - queryTokens.length; i += 1) {
    let matched = true;
    for (let j = 0; j < queryTokens.length; j += 1) {
      const token = normalizeTranscriptToken(words[i + j]!.w);
      if (j < lastOffset) {
        if (token !== queryTokens[j]) {
          matched = false;
          break;
        }
      } else if (!token.startsWith(queryTokens[j]!)) {
        matched = false;
        break;
      }
    }
    if (matched) {
      matches.push({ startIndex: i, endIndex: i + lastOffset });
      i += lastOffset;
    }
  }

  return matches;
}

export interface CleanClipOptions {
  removeFillers?: boolean;
  removePauses?: boolean;
  minPauseSec?: number;
  keepPausePaddingSec?: number;
  minCutoutSec?: number;
  minSubSegmentSec?: number;
  maxSegments?: number;
}

export interface CleanClipResult {
  segments: ClipSegment[];
  removedFillers: number;
  removedPauses: number;
  removedSec: number;
  changed: boolean;
}

interface InternalCutout {
  segIdx: number;
  start: number;
  end: number;
  fillerCount: number;
  pauseCount: number;
}

function roundSec(value: number): number {
  return Number(value.toFixed(3));
}

function cloneSegments(segments: ClipSegment[]): ClipSegment[] {
  return segments.map((s) => ({ ...s }));
}

export function cleanClipSilencesAndFillers(
  words: WordToken[],
  segments: ClipSegment[],
  options: CleanClipOptions = {},
): CleanClipResult {
  const removeFillers = options.removeFillers ?? true;
  const removePauses = options.removePauses ?? true;
  const minPauseSec = options.minPauseSec ?? 0.7;
  const keepPausePaddingSec = options.keepPausePaddingSec ?? 0.12;
  const minCutoutSec = options.minCutoutSec ?? 0.18;
  const minSubSegmentSec = options.minSubSegmentSec ?? 0.2;
  const maxSegments = Math.max(1, options.maxSegments ?? 20);

  if (
    segments.length === 0 ||
    words.length === 0 ||
    (!removeFillers && !removePauses)
  ) {
    return {
      segments: cloneSegments(segments),
      removedFillers: 0,
      removedPauses: 0,
      removedSec: 0,
      changed: false,
    };
  }

  const effectiveBounds: Array<{ start: number; end: number }> = [];
  const edgeFillersBySeg: number[] = [];
  const edgePausesBySeg: number[] = [];
  const allInternalCutouts: InternalCutout[] = [];

  for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
    const seg = segments[segIdx]!;
    const segWords = words
      .filter((w) => w.e > seg.start_sec + 0.01 && w.s < seg.end_sec - 0.01)
      .sort((a, b) => a.s - b.s);

    if (segWords.length === 0) {
      effectiveBounds.push({ start: seg.start_sec, end: seg.end_sec });
      edgeFillersBySeg.push(0);
      edgePausesBySeg.push(0);
      continue;
    }

    const keptIndices: number[] = [];
    for (let i = 0; i < segWords.length; i += 1) {
      if (!removeFillers || !isFillerWord(segWords[i]!.w)) {
        keptIndices.push(i);
      }
    }

    // Never empty out a segment that only contains filler words
    if (keptIndices.length === 0) {
      effectiveBounds.push({ start: seg.start_sec, end: seg.end_sec });
      edgeFillersBySeg.push(0);
      edgePausesBySeg.push(0);
      continue;
    }

    const firstKeptPos = keptIndices[0]!;
    const lastKeptPos = keptIndices[keptIndices.length - 1]!;
    const firstKept = segWords[firstKeptPos]!;
    const lastKept = segWords[lastKeptPos]!;

    let effectiveStart = seg.start_sec;
    let effectiveEnd = seg.end_sec;
    let edgeFillers = 0;
    let edgePauses = 0;

    // Leading silence / filler trims (free: 0 extra segments)
    if (removePauses && firstKept.s - seg.start_sec > minPauseSec) {
      effectiveStart = Math.max(seg.start_sec, firstKept.s - keepPausePaddingSec);
      edgePauses += 1;
    }
    if (removeFillers && firstKeptPos > 0) {
      const candidateStart = Math.max(effectiveStart, firstKept.s - 0.04);
      if (candidateStart < effectiveEnd - minSubSegmentSec) {
        effectiveStart = candidateStart;
        edgeFillers += firstKeptPos;
      }
    }

    // Trailing silence / filler trims (free: 0 extra segments)
    if (removePauses && seg.end_sec - lastKept.e > minPauseSec) {
      effectiveEnd = Math.min(seg.end_sec, lastKept.e + keepPausePaddingSec);
      edgePauses += 1;
    }
    if (removeFillers && lastKeptPos < segWords.length - 1) {
      const candidateEnd = Math.min(effectiveEnd, lastKept.e + 0.04);
      if (candidateEnd > effectiveStart + minSubSegmentSec) {
        effectiveEnd = candidateEnd;
        edgeFillers += segWords.length - 1 - lastKeptPos;
      }
    }

    if (effectiveEnd - effectiveStart < minSubSegmentSec) {
      effectiveStart = seg.start_sec;
      effectiveEnd = seg.end_sec;
      edgeFillers = 0;
      edgePauses = 0;
    }

    effectiveBounds.push({ start: effectiveStart, end: effectiveEnd });
    edgeFillersBySeg.push(edgeFillers);
    edgePausesBySeg.push(edgePauses);

    // Build internal cutouts strictly between consecutive kept words
    const rawCutouts: InternalCutout[] = [];
    for (let k = 0; k < keptIndices.length - 1; k += 1) {
      const prevIdx = keptIndices[k]!;
      const nextIdx = keptIndices[k + 1]!;
      const prevKept = segWords[prevIdx]!;
      const nextKept = segWords[nextIdx]!;
      const gap = nextKept.s - prevKept.e;

      if (nextIdx > prevIdx + 1 && removeFillers) {
        const runStart = segWords[prevIdx + 1]!;
        const runEnd = segWords[nextIdx - 1]!;
        const fillerCount = nextIdx - prevIdx - 1;
        let fillerSpeechDur = 0;
        for (let fi = prevIdx + 1; fi < nextIdx; fi += 1) {
          const fw = segWords[fi]!;
          fillerSpeechDur += Math.max(0, fw.e - fw.s);
        }
        const silentGap = Math.max(0, gap - fillerSpeechDur);
        let cutStart = Math.max(prevKept.e + 0.03, runStart.s - 0.02);
        let cutEnd = Math.min(nextKept.s - 0.03, runEnd.e + 0.02);
        let pauseCount = 0;

        if (removePauses && silentGap > minPauseSec) {
          cutStart = prevKept.e + keepPausePaddingSec;
          cutEnd = nextKept.s - keepPausePaddingSec;
          pauseCount = 1;
        }

        cutStart = Math.max(effectiveStart, cutStart);
        cutEnd = Math.min(effectiveEnd, cutEnd);
        if (cutEnd - cutStart >= minCutoutSec) {
          rawCutouts.push({
            segIdx,
            start: cutStart,
            end: cutEnd,
            fillerCount,
            pauseCount,
          });
        }
      } else if (removePauses && gap > minPauseSec) {
        const cutStart = Math.max(
          effectiveStart,
          prevKept.e + keepPausePaddingSec,
        );
        const cutEnd = Math.min(effectiveEnd, nextKept.s - keepPausePaddingSec);
        if (cutEnd - cutStart >= minCutoutSec) {
          rawCutouts.push({
            segIdx,
            start: cutStart,
            end: cutEnd,
            fillerCount: 0,
            pauseCount: 1,
          });
        }
      }
    }

    // Merge overlapping or touching cutouts inside this segment
    rawCutouts.sort((a, b) => a.start - b.start);
    const merged: InternalCutout[] = [];
    for (const c of rawCutouts) {
      const prev = merged[merged.length - 1];
      if (prev && c.start <= prev.end + minSubSegmentSec) {
        prev.end = Math.max(prev.end, c.end);
        prev.fillerCount += c.fillerCount;
        prev.pauseCount += c.pauseCount;
      } else {
        merged.push({ ...c });
      }
    }

    // Ensure cutouts do not create sliver leading/trailing sub-segments
    const filtered: InternalCutout[] = [];
    for (const c of merged) {
      const prevEnd =
        filtered.length > 0 ? filtered[filtered.length - 1]!.end : effectiveStart;
      if (c.start - prevEnd < minSubSegmentSec) continue;
      if (effectiveEnd - c.end < minSubSegmentSec) continue;
      filtered.push(c);
    }

    allInternalCutouts.push(...filtered);
  }

  // Respect maxSegments cap by keeping the highest-impact cutouts
  const splitBudget = Math.max(0, maxSegments - segments.length);
  const survivingCutouts =
    allInternalCutouts.length > splitBudget
      ? [...allInternalCutouts]
          .sort((a, b) => {
            const durDiff = b.end - b.start - (a.end - a.start);
            if (Math.abs(durDiff) > 1e-6) return durDiff;
            if (b.fillerCount !== a.fillerCount) {
              return b.fillerCount - a.fillerCount;
            }
            return a.segIdx - b.segIdx || a.start - b.start;
          })
          .slice(0, splitBudget)
      : allInternalCutouts;

  const cutoutsBySeg = new Map<number, InternalCutout[]>();
  for (const c of survivingCutouts) {
    const list = cutoutsBySeg.get(c.segIdx) ?? [];
    list.push(c);
    cutoutsBySeg.set(c.segIdx, list);
  }

  const nextSegments: ClipSegment[] = [];
  let removedFillers = 0;
  let removedPauses = 0;

  for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
    const orig = segments[segIdx]!;
    const bounds = effectiveBounds[segIdx]!;
    const segCutouts = (cutoutsBySeg.get(segIdx) ?? []).sort(
      (a, b) => a.start - b.start,
    );

    const produced: ClipSegment[] = [];
    let cursor = bounds.start;
    for (const c of segCutouts) {
      const subStart = roundSec(cursor);
      const subEnd = roundSec(c.start);
      if (subEnd - subStart >= 0.15) {
        produced.push({ start_sec: subStart, end_sec: subEnd });
      }
      cursor = c.end;
    }

    const tailStart = roundSec(cursor);
    const tailEnd = roundSec(bounds.end);
    if (tailEnd - tailStart >= 0.15) {
      produced.push({ start_sec: tailStart, end_sec: tailEnd });
    }

    if (produced.length === 0) {
      nextSegments.push({ ...orig });
      continue;
    }

    // Preserve any optional fields on single untouched-split segments
    if (produced.length === 1 && segCutouts.length === 0) {
      const only = produced[0]!;
      nextSegments.push({
        ...orig,
        start_sec: only.start_sec,
        end_sec: only.end_sec,
      });
    } else {
      nextSegments.push(...produced);
    }

    removedFillers += edgeFillersBySeg[segIdx]!;
    removedPauses += edgePausesBySeg[segIdx]!;
    for (const c of segCutouts) {
      removedFillers += c.fillerCount;
      removedPauses += c.pauseCount;
    }
  }

  const originalSec = segments.reduce(
    (sum, s) => sum + Math.max(0, s.end_sec - s.start_sec),
    0,
  );
  const cleanedSec = nextSegments.reduce(
    (sum, s) => sum + Math.max(0, s.end_sec - s.start_sec),
    0,
  );
  const removedSec = Number(Math.max(0, originalSec - cleanedSec).toFixed(2));
  const changed =
    removedSec >= 0.08 && (removedFillers > 0 || removedPauses > 0);

  return {
    segments: changed ? nextSegments : cloneSegments(segments),
    removedFillers: changed ? removedFillers : 0,
    removedPauses: changed ? removedPauses : 0,
    removedSec: changed ? removedSec : 0,
    changed,
  };
}

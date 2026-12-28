import type { WordToken } from "./types.js";

export interface WordOverlapBoundary {
  /** Index of the second word (overlaps with `index - 1`). */
  index: number;
  prevStartSec: number;
  prevEndSec: number;
  currStartSec: number;
  currEndSec: number;
  overlapSec: number;
  /** Safe feasible lower bound for the shared boundary (keeps prev word positive). */
  minBoundarySec: number;
  /** Safe feasible upper bound for the shared boundary (keeps curr word positive). */
  maxBoundarySec: number;
}

export interface ResolveWordOverlapsOptions {
  /** Optional map of word index -> preferred boundary time (e.g. quietest audio frame). */
  boundaryOverrides?: ReadonlyMap<number, number>;
  /** Minimum guaranteed positive duration per word in seconds (default 0.02s). */
  minWordDurSec?: number;
}

export interface ResolveWordOverlapsResult {
  words: WordToken[];
  overlapCount: number;
  resolvedCount: number;
}

function roundSec(val: number): number {
  return Number(Math.max(0, val).toFixed(3));
}

function syncTokenMs(token: WordToken): WordToken {
  return {
    ...token,
    s: roundSec(token.s),
    e: roundSec(token.e),
    startMs: Math.round(Math.max(0, token.s) * 1000),
    endMs: Math.round(Math.max(0, token.e) * 1000),
  };
}

/**
 * Finds all adjacent word pairs where `words[i].s < words[i - 1].e`.
 * Never reorders or removes words.
 */
export function findOverlappingWordBoundaries(
  words: WordToken[],
  minWordDurSec = 0.02,
): WordOverlapBoundary[] {
  if (!Array.isArray(words) || words.length < 2) return [];
  const minDur = Math.max(0.005, minWordDurSec);
  const out: WordOverlapBoundary[] = [];

  for (let i = 1; i < words.length; i += 1) {
    const prev = words[i - 1]!;
    const curr = words[i]!;
    if (
      !Number.isFinite(prev.s) ||
      !Number.isFinite(prev.e) ||
      !Number.isFinite(curr.s) ||
      !Number.isFinite(curr.e)
    ) {
      continue;
    }
    if (prev.granularity === "segment" || curr.granularity === "segment") {
      continue;
    }
    if (curr.s < prev.e) {
      const minBoundarySec = prev.s + minDur;
      const maxBoundarySec = curr.e - minDur;
      out.push({
        index: i,
        prevStartSec: prev.s,
        prevEndSec: prev.e,
        currStartSec: curr.s,
        currEndSec: curr.e,
        overlapSec: Number((prev.e - curr.s).toFixed(3)),
        minBoundarySec: roundSec(Math.min(minBoundarySec, maxBoundarySec)),
        maxBoundarySec: roundSec(Math.max(minBoundarySec, maxBoundarySec)),
      });
    }
  }

  return out;
}

/**
 * Resolves overlapping adjacent word timestamps (`curr.s < prev.e`) in place on
 * a cloned array:
 * - Uses `boundaryOverrides.get(i)` (e.g. quietest audio point) when provided,
 *   clamped to keep both words strictly positive duration.
 * - Otherwise uses the midpoint `(prev.e + curr.s) / 2` (or splits evenly if
 *   the two words' combined span is degenerate).
 * - Never reorders or removes words.
 * - Never leaves any word with zero or negative duration.
 */
export function resolveWordTimestampOverlaps(
  words: WordToken[],
  options?: ResolveWordOverlapsOptions,
): ResolveWordOverlapsResult {
  if (!Array.isArray(words) || words.length === 0) {
    return { words: [], overlapCount: 0, resolvedCount: 0 };
  }

  const minDur = Math.max(0.005, options?.minWordDurSec ?? 0.02);
  const overrides = options?.boundaryOverrides;
  const next: WordToken[] = words.map((w) => ({ ...w }));

  let overlapCount = 0;
  let resolvedCount = 0;

  // Ensure every single token starts with strictly positive duration first
  for (let i = 0; i < next.length; i += 1) {
    const t = next[i]!;
    if (!Number.isFinite(t.s) || !Number.isFinite(t.e)) continue;
    if (t.s < 0) t.s = 0;
    if (t.e <= t.s) {
      t.e = t.s + minDur;
      resolvedCount += 1;
    }
  }

  // Forward pass resolves every overlap strictly in order (handles chains like A->B->C)
  for (let i = 1; i < next.length; i += 1) {
    const prev = next[i - 1]!;
    const curr = next[i]!;
    if (
      !Number.isFinite(prev.s) ||
      !Number.isFinite(prev.e) ||
      !Number.isFinite(curr.s) ||
      !Number.isFinite(curr.e)
    ) {
      continue;
    }
    if (prev.granularity === "segment" || curr.granularity === "segment") {
      continue;
    }
    if (curr.s >= prev.e) continue;

    overlapCount += 1;

    const lo = prev.s + minDur;
    const hi = curr.e - minDur;
    let boundary: number;

    if (lo <= hi) {
      const preferred = overrides?.get(i);
      const raw =
        typeof preferred === "number" && Number.isFinite(preferred)
          ? preferred
          : (prev.e + curr.s) / 2;
      boundary = Math.min(hi, Math.max(lo, raw));
    } else {
      // Degenerate pair (e.g. second word starts before first word AND ends too close).
      // Split the combined span evenly while guaranteeing both words stay strictly > 0.
      const combinedEnd = Math.max(curr.e, prev.e, prev.s + minDur * 2);
      boundary = (prev.s + combinedEnd) / 2;
      if (curr.e <= boundary + 0.005) {
        curr.e = boundary + minDur;
      }
    }

    prev.e = roundSec(boundary);
    curr.s = roundSec(boundary);

    // Guarantee strictly positive duration even after 1ms rounding
    if (prev.e <= prev.s) {
      prev.e = roundSec(prev.s + minDur);
      curr.s = Math.max(curr.s, prev.e);
    }
    if (curr.e <= curr.s) {
      curr.e = roundSec(curr.s + minDur);
    }

    resolvedCount += 1;
  }

  return {
    words: next.map(syncTokenMs),
    overlapCount,
    resolvedCount,
  };
}

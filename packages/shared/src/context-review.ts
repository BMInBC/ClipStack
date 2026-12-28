import {
  computePaddedTimesFromIndices,
  scoreBoundaryCandidate,
} from "./boundary-scorer.js";
import type { ClipEditData, TimelineSourceRangeMs } from "./timeline.js";
import type {
  ClipSegment,
  TranscriptTimingGranularity,
  WordToken,
} from "./types.js";

export interface TranscriptTimingInspection {
  granularity: TranscriptTimingGranularity;
  isValid: boolean;
  reason?: string;
}

export interface ClipReviewContextSlice {
  startSec: number;
  endSec: number;
  startMs: number;
  endMs: number;
  startIdx: number;
  endIdx: number;
  words: WordToken[];
}

export interface ClipReviewContext {
  selected: ClipReviewContextSlice;
  beforeContext: ClipReviewContextSlice;
  afterContext: ClipReviewContextSlice;
  hasBeforeContext: boolean;
  hasAfterContext: boolean;
  contextWindowSec: number;
  granularity: TranscriptTimingGranularity;
}

export type ContextReviewWarningCode =
  | "cutoff_start"
  | "cutoff_end"
  | "response_or_continuation_start"
  | "unresolved_reference"
  | "setup_outside_start"
  | "qualification_outside_end";

export interface ContextReviewWarning {
  code: ContextReviewWarningCode;
  severity: "review";
  label: string;
  detail: string;
  suggestedAction?: "add_preceding_sentence" | "add_following_sentence";
}

export interface ContextReviewResult {
  needsReview: boolean;
  warnings: ContextReviewWarning[];
  granularity: TranscriptTimingGranularity;
  timingValid: boolean;
  timingReason?: string;
  durationWarning: string | null;
}

const RESPONSE_OR_CONTINUATION_OPENERS = new Set([
  "yes",
  "yeah",
  "yep",
  "no",
  "nope",
  "right",
  "exactly",
  "correct",
  "sure",
  "true",
  "agreed",
  "because",
  "so",
  "but",
  "and",
  "or",
  "however",
  "though",
  "although",
  "yet",
  "still",
  "then",
  "plus",
  "also",
  "actually",
  "well",
]);

const RESPONSE_OR_CONTINUATION_PHRASES = [
  "that's why",
  "that is why",
  "which is why",
  "and that's",
  "so that's",
  "as i said",
  "like i said",
  "like i mentioned",
  "as i mentioned",
  "to your point",
  "going back to",
];

const UNRESOLVED_REFERENT_WORDS = new Set([
  "that",
  "this",
  "they",
  "them",
  "their",
  "those",
  "these",
  "it",
  "he",
  "she",
  "him",
  "her",
]);

const UNRESOLVED_REFERENT_PHRASES = [
  "as i said",
  "like i said",
  "like i mentioned",
  "as i mentioned",
  "that thing",
  "that one",
  "that's what",
  "that is what",
  "that's why",
  "that is why",
];

const SETUP_OUTSIDE_PHRASES = [
  "here's why",
  "here is why",
  "here's how",
  "here is how",
  "let me explain",
  "for example",
  "for instance",
  "the question is",
  "asked me",
  "people ask",
  "think about",
  "imagine",
];

const QUALIFICATION_FOLLOW_OPENERS = new Set([
  "but",
  "however",
  "except",
  "unless",
  "although",
  "though",
  "actually",
  "wait",
  "still",
]);

const QUALIFICATION_FOLLOW_PHRASES = [
  "to be clear",
  "the caveat",
  "the catch is",
  "except for",
  "on the other hand",
  "that being said",
  "having said that",
  "not always",
];

function normalizeToken(raw: string): string {
  return raw.replace(/^[^a-zA-Z0-9']+|[^a-zA-Z0-9']+$/g, "").toLowerCase();
}

function endsWithTerminalPunct(raw: string): boolean {
  return /[.!?]["')\]]*$/.test(raw.trim());
}

function endsWithQuestionPunct(raw: string): boolean {
  return /\?["')\]]*$/.test(raw.trim());
}

function toMs(sec: number): number {
  return Math.max(0, Math.round(sec * 1000));
}

function clampDuration(val: number, maxDuration?: number | null): number {
  const safe = Math.max(0, Number.isFinite(val) ? val : 0);
  if (typeof maxDuration === "number" && Number.isFinite(maxDuration) && maxDuration > 0) {
    return Math.min(maxDuration, safe);
  }
  return safe;
}

/**
 * Inspects transcript tokens to determine whether valid timestamps exist and
 * what timing granularity ("word", "segment", or "none") is available.
 * Never invents word-level precision when only segment timing exists.
 */
export function inspectTranscriptTiming(
  words: WordToken[] | null | undefined,
  granularityHint?: TranscriptTimingGranularity | null,
): TranscriptTimingInspection {
  if (!Array.isArray(words) || words.length === 0) {
    return {
      granularity: "none",
      isValid: false,
      reason: "Transcript timestamps are not available for this project yet.",
    };
  }

  let hasSegmentToken = false;
  let validCount = 0;
  let invalidCount = 0;
  let outOfOrderCount = 0;
  let prevStart = -1;

  for (const token of words) {
    if (
      !token ||
      typeof token.w !== "string" ||
      !Number.isFinite(token.s) ||
      !Number.isFinite(token.e) ||
      token.s < 0 ||
      token.e <= token.s
    ) {
      invalidCount += 1;
      continue;
    }
    validCount += 1;
    if (token.granularity === "segment" || token.w.trim().includes(" ")) {
      hasSegmentToken = true;
    }
    if (prevStart >= 0 && token.s + 0.05 < prevStart) {
      outOfOrderCount += 1;
    }
    prevStart = token.s;
  }

  if (validCount === 0) {
    return {
      granularity: "none",
      isValid: false,
      reason: "Transcript timestamps are missing or invalid, so precision boundary editing is disabled.",
    };
  }

  if (invalidCount > Math.max(2, Math.floor(words.length * 0.25))) {
    return {
      granularity: "none",
      isValid: false,
      reason: "Too many transcript timestamps are invalid or corrupted to guarantee audio/video sync.",
    };
  }

  if (outOfOrderCount > Math.max(2, Math.floor(validCount * 0.25))) {
    return {
      granularity: "none",
      isValid: false,
      reason: "Transcript timestamps are out of order, so precision boundary editing is disabled.",
    };
  }

  if (granularityHint === "none") {
    return {
      granularity: "none",
      isValid: false,
      reason: "Transcript does not include usable timestamps.",
    };
  }

  const granularity: TranscriptTimingGranularity =
    granularityHint === "segment" || hasSegmentToken ? "segment" : "word";

  return {
    granularity,
    isValid: true,
  };
}

/**
 * Finds the start/end token index span that overlaps a clip's [startSec, endSec] range.
 */
export function findWordSpanForRange(
  words: WordToken[],
  startSec: number,
  endSec: number,
): { startIdx: number; endIdx: number } {
  if (words.length === 0) {
    return { startIdx: -1, endIdx: -1 };
  }

  let startIdx = -1;
  let endIdx = -1;
  for (let i = 0; i < words.length; i++) {
    const token = words[i]!;
    if (!Number.isFinite(token.s) || !Number.isFinite(token.e)) continue;
    // Require meaningful overlap (> 20ms) so adjacent padded words don't bleed in
    const overlapStart = Math.max(token.s, startSec);
    const overlapEnd = Math.min(token.e, endSec);
    if (overlapEnd - overlapStart > 0.02) {
      if (startIdx === -1) startIdx = i;
      endIdx = i;
    }
  }

  return { startIdx, endIdx };
}

/**
 * Builds two clearly separated transcript views for a clip candidate:
 * - selected: the active clip range included in preview & export
 * - beforeContext / afterContext: ~10s of surrounding excluded transcript for review only
 */
export function buildClipReviewContext(
  words: WordToken[],
  selectedStartSec: number,
  selectedEndSec: number,
  options?: {
    contextWindowSec?: number;
    sourceDurationSec?: number | null;
    granularityHint?: TranscriptTimingGranularity | null;
  },
): ClipReviewContext {
  const inspection = inspectTranscriptTiming(words, options?.granularityHint);
  const contextWindowSec = Math.max(1, options?.contextWindowSec ?? 10);
  const maxMediaEnd =
    typeof options?.sourceDurationSec === "number" &&
    Number.isFinite(options.sourceDurationSec) &&
    options.sourceDurationSec > 0
      ? options.sourceDurationSec
      : words.length > 0
        ? Math.max(selectedEndSec, words[words.length - 1]!.e)
        : selectedEndSec;

  const safeStart = clampDuration(selectedStartSec, maxMediaEnd);
  const safeEnd = Math.max(safeStart, clampDuration(selectedEndSec, maxMediaEnd));

  const emptySlice = (s: number, e: number): ClipReviewContextSlice => ({
    startSec: Number(s.toFixed(3)),
    endSec: Number(e.toFixed(3)),
    startMs: toMs(s),
    endMs: toMs(e),
    startIdx: -1,
    endIdx: -1,
    words: [],
  });

  if (!inspection.isValid || words.length === 0) {
    return {
      selected: emptySlice(safeStart, safeEnd),
      beforeContext: emptySlice(Math.max(0, safeStart - contextWindowSec), safeStart),
      afterContext: emptySlice(safeEnd, Math.min(maxMediaEnd, safeEnd + contextWindowSec)),
      hasBeforeContext: false,
      hasAfterContext: false,
      contextWindowSec,
      granularity: inspection.granularity,
    };
  }

  const { startIdx, endIdx } = findWordSpanForRange(words, safeStart, safeEnd);
  const selectedWords =
    startIdx !== -1 && endIdx >= startIdx ? words.slice(startIdx, endIdx + 1) : [];

  const beforeWindowStart = Math.max(0, safeStart - contextWindowSec);
  const afterWindowEnd = Math.min(maxMediaEnd, safeEnd + contextWindowSec);

  let beforeStartIdx = -1;
  let beforeEndIdx = -1;
  const beforeUpperBound = startIdx !== -1 ? startIdx : words.length;
  for (let i = 0; i < beforeUpperBound; i++) {
    const token = words[i]!;
    if (token.e > beforeWindowStart && token.s < safeStart) {
      if (beforeStartIdx === -1) beforeStartIdx = i;
      beforeEndIdx = i;
    }
  }

  let afterStartIdx = -1;
  let afterEndIdx = -1;
  const afterLowerBound = endIdx !== -1 ? endIdx + 1 : 0;
  for (let i = afterLowerBound; i < words.length; i++) {
    const token = words[i]!;
    if (token.s >= safeEnd - 0.02 && token.s < afterWindowEnd) {
      if (afterStartIdx === -1) afterStartIdx = i;
      afterEndIdx = i;
    }
  }

  const beforeWords =
    beforeStartIdx !== -1 && beforeEndIdx >= beforeStartIdx
      ? words.slice(beforeStartIdx, beforeEndIdx + 1)
      : [];
  const afterWords =
    afterStartIdx !== -1 && afterEndIdx >= afterStartIdx
      ? words.slice(afterStartIdx, afterEndIdx + 1)
      : [];

  return {
    selected: {
      startSec: Number(safeStart.toFixed(3)),
      endSec: Number(safeEnd.toFixed(3)),
      startMs: toMs(safeStart),
      endMs: toMs(safeEnd),
      startIdx,
      endIdx,
      words: selectedWords,
    },
    beforeContext: {
      startSec: Number(
        (beforeWords[0]?.s ?? beforeWindowStart).toFixed(3),
      ),
      endSec: Number(
        (beforeWords[beforeWords.length - 1]?.e ?? safeStart).toFixed(3),
      ),
      startMs: toMs(beforeWords[0]?.s ?? beforeWindowStart),
      endMs: toMs(beforeWords[beforeWords.length - 1]?.e ?? safeStart),
      startIdx: beforeStartIdx,
      endIdx: beforeEndIdx,
      words: beforeWords,
    },
    afterContext: {
      startSec: Number(
        (afterWords[0]?.s ?? safeEnd).toFixed(3),
      ),
      endSec: Number(
        (afterWords[afterWords.length - 1]?.e ?? afterWindowEnd).toFixed(3),
      ),
      startMs: toMs(afterWords[0]?.s ?? safeEnd),
      endMs: toMs(afterWords[afterWords.length - 1]?.e ?? afterWindowEnd),
      startIdx: afterStartIdx,
      endIdx: afterEndIdx,
      words: afterWords,
    },
    hasBeforeContext: beforeWords.length > 0,
    hasAfterContext: afterWords.length > 0,
    contextWindowSec,
    granularity: inspection.granularity,
  };
}

/**
 * Produces advisory, non-blocking context-review signals for a clip draft.
 * Never claims an automated score is proof that a clip is right or wrong.
 */
export function evaluateClipContextReview(
  words: WordToken[],
  selectedStartSec: number,
  selectedEndSec: number,
  options?: {
    contextWindowSec?: number;
    sourceDurationSec?: number | null;
    granularityHint?: TranscriptTimingGranularity | null;
    targetMaxDurationSec?: number;
  },
): ContextReviewResult {
  const inspection = inspectTranscriptTiming(words, options?.granularityHint);
  const targetMaxDurationSec = options?.targetMaxDurationSec ?? 90;
  const clipDuration = Math.max(0, selectedEndSec - selectedStartSec);
  const durationWarning =
    clipDuration > targetMaxDurationSec
      ? `Clip is ${Math.round(clipDuration)}s (above ${targetMaxDurationSec}s target). Full spoken words are preserved — trim manually if you want it shorter.`
      : null;

  if (!inspection.isValid) {
    return {
      needsReview: false,
      warnings: [],
      granularity: inspection.granularity,
      timingValid: false,
      timingReason: inspection.reason,
      durationWarning,
    };
  }

  const ctx = buildClipReviewContext(words, selectedStartSec, selectedEndSec, {
    contextWindowSec: options?.contextWindowSec ?? 10,
    sourceDurationSec: options?.sourceDurationSec,
    granularityHint: inspection.granularity,
  });

  const warnings: ContextReviewWarning[] = [];
  const { startIdx, endIdx, words: selectedWords } = ctx.selected;

  if (selectedWords.length === 0 || startIdx === -1 || endIdx === -1) {
    return {
      needsReview: false,
      warnings,
      granularity: inspection.granularity,
      timingValid: true,
      durationWarning,
    };
  }

  // Flatten spoken tokens for text-level checks (works for both word & segment granularity)
  const selectedTextTokens = selectedWords
    .flatMap((t) => t.w.trim().split(/\s+/))
    .filter(Boolean);
  const beforeTextTokens = ctx.beforeContext.words
    .flatMap((t) => t.w.trim().split(/\s+/))
    .filter(Boolean);
  const afterTextTokens = ctx.afterContext.words
    .flatMap((t) => t.w.trim().split(/\s+/))
    .filter(Boolean);

  const boundaryEval =
    inspection.granularity === "word"
      ? scoreBoundaryCandidate(words, startIdx, endIdx)
      : null;

  // 1. Cut-off sentence at start or end
  const prevWord = startIdx > 0 ? words[startIdx - 1]! : null;
  const firstSelectedToken = selectedTextTokens[0] ?? "";
  const startsMidSentence =
    boundaryEval
      ? boundaryEval.penalties.some(
          (p) =>
            p.startsWith("start_mid_sentence") ||
            p.startsWith("start_after_clause_punctuation") ||
            p.startsWith("start_mid_clause_particle"),
        )
      : Boolean(prevWord && !endsWithTerminalPunct(prevWord.w) && words[startIdx]!.s - prevWord.e < 0.45);

  if (startsMidSentence && ctx.hasBeforeContext) {
    warnings.push({
      code: "cutoff_start",
      severity: "review",
      label: "Opening may start mid-sentence",
      detail: `Starts on "${firstSelectedToken}" without a clear sentence break before it.`,
      suggestedAction: "add_preceding_sentence",
    });
  }

  const lastSelectedToken = selectedTextTokens[selectedTextTokens.length - 1] ?? "";
  const nextWord = endIdx < words.length - 1 ? words[endIdx + 1]! : null;
  const endsMidSentence =
    boundaryEval
      ? boundaryEval.penalties.some(
          (p) =>
            p.startsWith("end_before_thought_finished") ||
            p.startsWith("end_on_clause_punctuation") ||
            p.startsWith("end_dangling_") ||
            p.startsWith("end_continues_into_next_clause") ||
            p.startsWith("end_unresolved_setup"),
        )
      : Boolean(nextWord && !endsWithTerminalPunct(lastSelectedToken) && nextWord.s - words[endIdx]!.e < 0.45);

  if (endsMidSentence && ctx.hasAfterContext) {
    warnings.push({
      code: "cutoff_end",
      severity: "review",
      label: "Ending may cut off mid-thought",
      detail: `Ends on "${lastSelectedToken}" before the speaker finishes the sentence.`,
      suggestedAction: "add_following_sentence",
    });
  } else if (!ctx.hasAfterContext && boundaryEval) {
    const sourceEdgeIncomplete = boundaryEval.penalties.some(
      (p) =>
        p.startsWith("end_dangling_") ||
        p.startsWith("end_on_clause_punctuation") ||
        p.startsWith("end_unresolved_setup"),
    );
    if (sourceEdgeIncomplete) {
      warnings.push({
        code: "cutoff_end",
        severity: "review",
        label: "Source video ends mid-sentence",
        detail: `Ends on "${lastSelectedToken}" at the end of the source recording — review before exporting.`,
      });
    }
  }

  // 2. Opening begins with a response or continuation
  const openingWindowText = selectedTextTokens
    .slice(0, 6)
    .map(normalizeToken)
    .join(" ");
  const firstNorm = normalizeToken(firstSelectedToken);
  const matchedContPhrase = RESPONSE_OR_CONTINUATION_PHRASES.find((p) =>
    openingWindowText.startsWith(p),
  );
  if (
    ctx.hasBeforeContext &&
    (matchedContPhrase || RESPONSE_OR_CONTINUATION_OPENERS.has(firstNorm))
  ) {
    warnings.push({
      code: "response_or_continuation_start",
      severity: "review",
      label: "Opening sounds like a response or continuation",
      detail: `Begins with "${matchedContPhrase ?? firstSelectedToken}", which may rely on what was said just before.`,
      suggestedAction: "add_preceding_sentence",
    });
  }

  // 3. Unresolved references ("that", "they", "as I said") when nearby preceding context exists
  if (ctx.hasBeforeContext) {
    const openingSlice = selectedTextTokens.slice(0, 12).map(normalizeToken);
    const openingJoined = openingSlice.join(" ");
    const matchedRefPhrase = UNRESOLVED_REFERENT_PHRASES.find((p) =>
      openingJoined.includes(p),
    );
    const matchedRefWord = openingSlice
      .slice(0, 5)
      .find((tok) => UNRESOLVED_REFERENT_WORDS.has(tok));

    if (matchedRefPhrase || matchedRefWord) {
      warnings.push({
        code: "unresolved_reference",
        severity: "review",
        label: "Possible missing context",
        detail: `Uses "${matchedRefPhrase ?? matchedRefWord}" near the start — check the text before this clip so viewers know what it refers to.`,
        suggestedAction: "add_preceding_sentence",
      });
    }
  }

  // 4. Setup or qualification appears just outside the selected range
  if (ctx.hasBeforeContext && beforeTextTokens.length > 0) {
    const tailBefore = beforeTextTokens.slice(-14);
    const tailBeforeLast = tailBefore[tailBefore.length - 1] ?? "";
    const tailBeforeJoined = tailBefore.map(normalizeToken).join(" ");
    const hasPrecedingQuestion =
      endsWithQuestionPunct(tailBeforeLast) ||
      tailBefore.slice(-6).some((t) => endsWithQuestionPunct(t));
    const matchedSetupPhrase = SETUP_OUTSIDE_PHRASES.find((p) =>
      tailBeforeJoined.includes(p),
    );

    if (hasPrecedingQuestion || matchedSetupPhrase) {
      warnings.push({
        code: "setup_outside_start",
        severity: "review",
        label: hasPrecedingQuestion
          ? "Question appears just before this clip"
          : "Setup appears just before this clip",
        detail: hasPrecedingQuestion
          ? "The excluded transcript right before this clip ends with a question that may frame the answer."
          : `Excluded context right before this clip includes "${matchedSetupPhrase}".`,
        suggestedAction: "add_preceding_sentence",
      });
    }
  }

  if (ctx.hasAfterContext && afterTextTokens.length > 0) {
    const headAfter = afterTextTokens.slice(0, 8);
    const firstAfterNorm = normalizeToken(headAfter[0] ?? "");
    const headAfterJoined = headAfter.map(normalizeToken).join(" ");
    const matchedQualPhrase = QUALIFICATION_FOLLOW_PHRASES.find((p) =>
      headAfterJoined.startsWith(p),
    );
    if (matchedQualPhrase || QUALIFICATION_FOLLOW_OPENERS.has(firstAfterNorm)) {
      warnings.push({
        code: "qualification_outside_end",
        severity: "review",
        label: "Qualification or caveat follows right after",
        detail: `Excluded context right after this clip starts with "${matchedQualPhrase ?? headAfter[0]}" — check if omitting it changes the speaker's meaning.`,
        suggestedAction: "add_following_sentence",
      });
    }
  }

  return {
    needsReview: warnings.length > 0,
    warnings,
    granularity: inspection.granularity,
    timingValid: true,
    durationWarning,
  };
}

const WHOLE_CLIP_OPENING_CODES = new Set<ContextReviewWarningCode>([
  "cutoff_start",
  "response_or_continuation_start",
  "unresolved_reference",
  "setup_outside_start",
]);

const WHOLE_CLIP_CLOSING_CODES = new Set<ContextReviewWarningCode>([
  "cutoff_end",
  "qualification_outside_end",
]);

/**
 * Evaluates context-review warnings against the WHOLE clip rather than one
 * individual segment:
 * - Opening checks inspect the start of the FIRST segment in play order.
 * - Closing checks inspect the end of the LAST segment in play order.
 * - Duration warning sums the actual duration of all kept segments.
 */
export function evaluateWholeClipContextReview(
  words: WordToken[],
  segments: ClipSegment[],
  options?: {
    contextWindowSec?: number;
    sourceDurationSec?: number | null;
    granularityHint?: TranscriptTimingGranularity | null;
    targetMaxDurationSec?: number;
  },
): ContextReviewResult {
  if (!Array.isArray(segments) || segments.length === 0) {
    return evaluateClipContextReview(words, 0, 0, options);
  }
  if (segments.length === 1) {
    const only = segments[0]!;
    return evaluateClipContextReview(words, only.start_sec, only.end_sec, options);
  }

  const first = segments[0]!;
  const last = segments[segments.length - 1]!;
  const openReview = evaluateClipContextReview(
    words,
    first.start_sec,
    first.end_sec,
    options,
  );
  const closeReview = evaluateClipContextReview(
    words,
    last.start_sec,
    last.end_sec,
    options,
  );

  if (!openReview.timingValid) {
    return openReview;
  }

  const targetMaxDurationSec = options?.targetMaxDurationSec ?? 90;
  const totalDurationSec = segments.reduce(
    (sum, s) => sum + Math.max(0, s.end_sec - s.start_sec),
    0,
  );
  const durationWarning =
    totalDurationSec > targetMaxDurationSec
      ? `Clip is ${Math.round(totalDurationSec)}s (above ${targetMaxDurationSec}s target). Full spoken words are preserved — trim manually if you want it shorter.`
      : null;

  const warnings: ContextReviewWarning[] = [
    ...openReview.warnings.filter((w) => WHOLE_CLIP_OPENING_CODES.has(w.code)),
    ...closeReview.warnings.filter((w) => WHOLE_CLIP_CLOSING_CODES.has(w.code)),
  ];

  return {
    needsReview: warnings.length > 0,
    warnings,
    granularity: openReview.granularity,
    timingValid: true,
    durationWarning,
  };
}

/**
 * Computes new [startSec, endSec] bounds that add the preceding or following sentence
 * (or segment when only segment-level timing exists). Returns null if no sentence
 * exists in that direction.
 */
export function computeSentenceExpansionBounds(
  words: WordToken[],
  selectedStartSec: number,
  selectedEndSec: number,
  direction: "preceding" | "following",
  options?: {
    sourceDurationSec?: number | null;
    granularityHint?: TranscriptTimingGranularity | null;
    leadPadSec?: number;
    tailPadSec?: number;
    maxSentenceWords?: number;
  },
): { startSec: number; endSec: number; startMs: number; endMs: number } | null {
  const inspection = inspectTranscriptTiming(words, options?.granularityHint);
  if (!inspection.isValid || words.length === 0) return null;

  const { startIdx, endIdx } = findWordSpanForRange(
    words,
    selectedStartSec,
    selectedEndSec,
  );
  if (startIdx === -1 || endIdx === -1) return null;

  const maxMediaEnd =
    typeof options?.sourceDurationSec === "number" &&
    Number.isFinite(options.sourceDurationSec) &&
    options.sourceDurationSec > 0
      ? options.sourceDurationSec
      : words[words.length - 1]!.e;

  const leadPadSec =
    inspection.granularity === "segment" ? 0 : (options?.leadPadSec ?? 0.04);
  const tailPadSec =
    inspection.granularity === "segment" ? 0 : (options?.tailPadSec ?? 0.1);
  const maxSentenceWords = options?.maxSentenceWords ?? 35;

  if (direction === "preceding") {
    if (startIdx <= 0) return null;

    let newStartIdx = startIdx - 1;
    if (inspection.granularity === "word") {
      // Walk backward from startIdx - 1 until we hit the start of that sentence
      // (a previous terminal punctuation mark or a >= 0.55s speech pause)
      let steps = 0;
      while (newStartIdx > 0 && steps < maxSentenceWords) {
        const prev = words[newStartIdx - 1]!;
        const curr = words[newStartIdx]!;
        const gap = curr.s - prev.e;
        if (endsWithTerminalPunct(prev.w) || gap >= 0.55) {
          break;
        }
        newStartIdx -= 1;
        steps += 1;
      }
    }

    const padded = computePaddedTimesFromIndices(words, newStartIdx, endIdx, {
      leadPadSec,
      tailPadSec,
    });
    const nextStart = clampDuration(padded.startSec, maxMediaEnd);
    const nextEnd = Math.max(
      nextStart + 0.5,
      clampDuration(Math.max(selectedEndSec, padded.endSec), maxMediaEnd),
    );
    if (nextStart >= selectedStartSec - 0.01) return null;
    return {
      startSec: Number(nextStart.toFixed(3)),
      endSec: Number(nextEnd.toFixed(3)),
      startMs: toMs(nextStart),
      endMs: toMs(nextEnd),
    };
  }

  // direction === "following"
  if (endIdx >= words.length - 1) return null;

  let newEndIdx = endIdx + 1;
  if (inspection.granularity === "word") {
    let steps = 0;
    while (newEndIdx < words.length - 1 && steps < maxSentenceWords) {
      const curr = words[newEndIdx]!;
      const next = words[newEndIdx + 1]!;
      const gap = next.s - curr.e;
      if (endsWithTerminalPunct(curr.w) || gap >= 0.55) {
        break;
      }
      newEndIdx += 1;
      steps += 1;
    }
  }

  const padded = computePaddedTimesFromIndices(words, startIdx, newEndIdx, {
    leadPadSec,
    tailPadSec,
  });
  const nextStart = clampDuration(Math.min(selectedStartSec, padded.startSec), maxMediaEnd);
  const nextEnd = Math.max(
    nextStart + 0.5,
    clampDuration(padded.endSec, maxMediaEnd),
  );
  if (nextEnd <= selectedEndSec + 0.01) return null;
  return {
    startSec: Number(nextStart.toFixed(3)),
    endSec: Number(nextEnd.toFixed(3)),
    startMs: toMs(nextStart),
    endMs: toMs(nextEnd),
  };
}

/**
 * Computes new [startSec, endSec] bounds that extend the clip by one preceding
 * or following word (or one segment when only segment-level timing exists).
 * Returns null if already at the start/end of the transcript.
 */
export function computeWordExpansionBounds(
  words: WordToken[],
  selectedStartSec: number,
  selectedEndSec: number,
  direction: "preceding" | "following",
  options?: {
    sourceDurationSec?: number | null;
    granularityHint?: TranscriptTimingGranularity | null;
    leadPadSec?: number;
    tailPadSec?: number;
  },
): { startSec: number; endSec: number; startMs: number; endMs: number } | null {
  const inspection = inspectTranscriptTiming(words, options?.granularityHint);
  if (!inspection.isValid || words.length === 0) return null;

  const { startIdx, endIdx } = findWordSpanForRange(
    words,
    selectedStartSec,
    selectedEndSec,
  );
  if (startIdx === -1 || endIdx === -1) return null;

  const maxMediaEnd =
    typeof options?.sourceDurationSec === "number" &&
    Number.isFinite(options.sourceDurationSec) &&
    options.sourceDurationSec > 0
      ? options.sourceDurationSec
      : words[words.length - 1]!.e;

  const leadPadSec =
    inspection.granularity === "segment" ? 0 : (options?.leadPadSec ?? 0.04);
  const tailPadSec =
    inspection.granularity === "segment" ? 0 : (options?.tailPadSec ?? 0.1);

  if (direction === "preceding") {
    if (startIdx <= 0) return null;
    let newStartIdx = startIdx - 1;
    // Skip past any word already covered by existing lead padding
    while (newStartIdx > 0 && words[newStartIdx]!.s >= selectedStartSec - 0.005) {
      newStartIdx -= 1;
    }
    const padded = computePaddedTimesFromIndices(words, newStartIdx, endIdx, {
      leadPadSec,
      tailPadSec,
    });
    const rawNextStart = Math.min(padded.startSec, words[newStartIdx]!.s);
    const nextStart = clampDuration(rawNextStart, maxMediaEnd);
    const nextEnd = Math.max(
      nextStart + 0.5,
      clampDuration(Math.max(selectedEndSec, padded.endSec), maxMediaEnd),
    );
    if (nextStart >= selectedStartSec - 0.001) return null;
    return {
      startSec: Number(nextStart.toFixed(3)),
      endSec: Number(nextEnd.toFixed(3)),
      startMs: toMs(nextStart),
      endMs: toMs(nextEnd),
    };
  }

  if (endIdx >= words.length - 1) return null;
  let newEndIdx = endIdx + 1;
  // Skip past any word already covered by existing tail padding
  while (
    newEndIdx < words.length - 1 &&
    words[newEndIdx]!.e <= selectedEndSec + 0.005
  ) {
    newEndIdx += 1;
  }
  const padded = computePaddedTimesFromIndices(words, startIdx, newEndIdx, {
    leadPadSec,
    tailPadSec,
  });
  const nextStart = clampDuration(
    Math.min(selectedStartSec, padded.startSec),
    maxMediaEnd,
  );
  // Guarantee the newly added word is cleanly included inside the clip boundary
  const rawNextEnd = Math.max(padded.endSec, words[newEndIdx]!.e + 0.025);
  const nextEnd = Math.max(
    nextStart + 0.5,
    clampDuration(rawNextEnd, maxMediaEnd),
  );
  if (nextEnd <= selectedEndSec + 0.001) return null;
  return {
    startSec: Number(nextStart.toFixed(3)),
    endSec: Number(nextEnd.toFixed(3)),
    startMs: toMs(nextStart),
    endMs: toMs(nextEnd),
  };
}

/**
 * Snaps a manual transcript boundary edit to whole word (or segment) boundaries
 * with small configurable audio/video padding, clamped to [0, sourceDurationSec].
 * Never cuts a spoken word mid-token.
 */
export function snapManualBoundaryEdit(
  words: WordToken[],
  targetStartSec: number,
  targetEndSec: number,
  options?: {
    sourceDurationSec?: number | null;
    granularityHint?: TranscriptTimingGranularity | null;
    leadPadSec?: number;
    tailPadSec?: number;
    startIdx?: number;
    endIdx?: number;
  },
): { startSec: number; endSec: number; startMs: number; endMs: number } | null {
  const inspection = inspectTranscriptTiming(words, options?.granularityHint);
  if (!inspection.isValid || words.length === 0) return null;
  if (!Number.isFinite(targetStartSec) || !Number.isFinite(targetEndSec)) {
    return null;
  }

  const maxMediaEnd =
    typeof options?.sourceDurationSec === "number" &&
    Number.isFinite(options.sourceDurationSec) &&
    options.sourceDurationSec > 0
      ? options.sourceDurationSec
      : words[words.length - 1]!.e;

  // Use explicit token index when provided (avoids ambiguity when adjacent words share timestamps)
  let bestStartIdx =
    typeof options?.startIdx === "number" &&
    options.startIdx >= 0 &&
    options.startIdx < words.length
      ? options.startIdx
      : -1;
  if (bestStartIdx === -1) {
    bestStartIdx = 0;
    let minStartDiff = Number.POSITIVE_INFINITY;
    for (let i = 0; i < words.length; i++) {
      const diff = Math.abs(words[i]!.s - targetStartSec);
      if (diff < minStartDiff) {
        minStartDiff = diff;
        bestStartIdx = i;
      }
    }
  }

  let bestEndIdx =
    typeof options?.endIdx === "number" &&
    options.endIdx >= bestStartIdx &&
    options.endIdx < words.length
      ? options.endIdx
      : -1;
  if (bestEndIdx === -1) {
    bestEndIdx = bestStartIdx;
    let minEndDiff = Number.POSITIVE_INFINITY;
    for (let i = bestStartIdx; i < words.length; i++) {
      const diff = Math.abs(words[i]!.e - targetEndSec);
      if (diff < minEndDiff) {
        minEndDiff = diff;
        bestEndIdx = i;
      }
    }
  }

  const leadPadSec =
    inspection.granularity === "segment" ? 0 : (options?.leadPadSec ?? 0.04);
  const tailPadSec =
    inspection.granularity === "segment" ? 0 : (options?.tailPadSec ?? 0.1);

  const padded = computePaddedTimesFromIndices(words, bestStartIdx, bestEndIdx, {
    leadPadSec,
    tailPadSec,
  });

  // When the user explicitly picked a start word, ensure the preceding word is excluded.
  // If Whisper gave consecutive words identical/overlapping timestamps (e.g. "like" and "if"
  // both at 12.40-12.60s), estimate the proportional split point inside the shared span so
  // the audio/video cut actually skips past the earlier word(s).
  let adjustedStart = padded.startSec;
  if (typeof options?.startIdx === "number" && bestStartIdx > 0) {
    const prevWord = words[bestStartIdx - 1]!;
    const pickedWord = words[bestStartIdx]!;
    if (prevWord.e <= pickedWord.s) {
      adjustedStart = Math.max(adjustedStart, prevWord.e + 0.005);
    } else {
      // Find contiguous cluster of words overlapping/sharing the same start window
      let clusterStart = bestStartIdx;
      while (
        clusterStart > 0 &&
        (Math.abs(words[clusterStart - 1]!.s - pickedWord.s) <= 0.03 ||
          words[clusterStart - 1]!.e > pickedWord.s + 0.02)
      ) {
        clusterStart -= 1;
      }
      let clusterEnd = bestStartIdx;
      while (
        clusterEnd < words.length - 1 &&
        (Math.abs(words[clusterEnd + 1]!.s - pickedWord.s) <= 0.03 ||
          words[clusterEnd + 1]!.s < pickedWord.e - 0.02)
      ) {
        clusterEnd += 1;
      }

      const clusterMinS = Math.min(
        ...words.slice(clusterStart, clusterEnd + 1).map((w) => w.s),
      );
      const clusterMaxE = Math.max(
        ...words.slice(clusterStart, clusterEnd + 1).map((w) => w.e),
      );
      const span = clusterMaxE - clusterMinS;

      if (bestStartIdx > clusterStart && span > 0.04) {
        const weight = (w: string) => Math.max(1, w.replace(/[^a-zA-Z0-9]/g, "").length);
        let beforeWeight = 0;
        let totalWeight = 0;
        for (let i = clusterStart; i <= clusterEnd; i++) {
          const wt = weight(words[i]!.w);
          if (i < bestStartIdx) beforeWeight += wt;
          totalWeight += wt;
        }
        const frac = totalWeight > 0 ? beforeWeight / totalWeight : 0.5;
        adjustedStart = clusterMinS + span * frac;
      } else {
        adjustedStart = pickedWord.s;
      }
    }
  }

  // When the user explicitly picked an end word, ensure that word is cleanly included
  // without pushing past the start of the next spoken word.
  let adjustedEnd = padded.endSec;
  if (typeof options?.endIdx === "number") {
    const pickedEnd = words[bestEndIdx]!;
    const nextWord = bestEndIdx + 1 < words.length ? words[bestEndIdx + 1] : null;
    const desiredEnd = pickedEnd.e + 0.025;
    const safeEnd = nextWord
      ? nextWord.s > pickedEnd.e + 0.005
        ? Math.min(desiredEnd, nextWord.s - 0.005)
        : pickedEnd.e
      : desiredEnd;
    adjustedEnd = Math.max(adjustedEnd, safeEnd);
  }

  const clampedStart = clampDuration(adjustedStart, maxMediaEnd);
  const clampedEnd = clampDuration(adjustedEnd, maxMediaEnd);
  if (clampedEnd <= clampedStart + 0.05) return null;

  return {
    startSec: Number(clampedStart.toFixed(3)),
    endSec: Number(clampedEnd.toFixed(3)),
    startMs: toMs(clampedStart),
    endMs: toMs(clampedEnd),
  };
}

/**
 * Returns true if the clip's current segments differ from its stored original AI candidate segments.
 */
export function hasModifiedClipBoundaries(
  editData: Pick<ClipEditData, "segments" | "original_segments"> | null | undefined,
): boolean {
  if (!editData?.original_segments || editData.original_segments.length === 0) {
    return false;
  }
  const current: TimelineSourceRangeMs[] = editData.segments ?? [];
  const original: TimelineSourceRangeMs[] = editData.original_segments;
  if (current.length !== original.length) return true;
  for (let i = 0; i < current.length; i++) {
    if (
      Math.abs(current[i]!.start_ms - original[i]!.start_ms) > 15 ||
      Math.abs(current[i]!.end_ms - original[i]!.end_ms) > 15
    ) {
      return true;
    }
  }
  return false;
}

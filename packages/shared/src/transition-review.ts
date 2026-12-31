import { scoreBoundaryCandidate } from "./boundary-scorer.js";
import {
  buildClipReviewContext,
  evaluateClipContextReview,
  findWordSpanForRange,
  inspectTranscriptTiming,
} from "./context-review.js";
import type {
  ClipSegment,
  TranscriptTimingGranularity,
  WordToken,
} from "./types.js";

export type TransitionMode = "hard_cut" | "audio_crossfade";

export interface CutTransitionSetting {
  /** Join between segments[cut_index] and segments[cut_index + 1] */
  cut_index: number;
  mode: TransitionMode;
  /** Audio crossfade duration in ms when mode === "audio_crossfade" (30..200ms) */
  crossfade_ms?: number;
}

export type TransitionIssueCode =
  | "unreliable_timing"
  | "mid_word_cut"
  | "mid_sentence_out"
  | "mid_sentence_in"
  | "missing_setup_in"
  | "abrupt_audio_jump"
  | "repeated_take"
  | "topic_change";

export interface TransitionIssue {
  code: TransitionIssueCode;
  severity: "review" | "info";
  label: string;
  detail: string;
  suggestedAction?:
    | "extend_outgoing_sentence"
    | "extend_incoming_preceding_sentence"
    | "restore_outgoing_pause"
    | "use_audio_crossfade"
    | "use_hard_cut";
}

export interface SegmentTransitionEvaluation {
  cutIndex: number;
  status: "clean" | "review" | "unverified";
  granularity: TranscriptTimingGranularity;
  timingValid: boolean;
  timingReason?: string;
  issues: TransitionIssue[];
  recommendedMode: TransitionMode;
  recommendedCrossfadeMs: number;
  outgoingTailText: string;
  outgoingExcludedAfterText: string;
  incomingExcludedBeforeText: string;
  incomingHeadText: string;
  sourceGapSec: number;
  canRestoreOutgoingPause: boolean;
}

export interface ClipSegmentsValidationResult {
  valid: boolean;
  timingValid: boolean;
  granularity: TranscriptTimingGranularity;
  errors: string[];
  midWordCutIndices: number[];
}

export const DEFAULT_AUDIO_CROSSFADE_MS = 80;
export const MIN_AUDIO_CROSSFADE_MS = 30;
export const MAX_AUDIO_CROSSFADE_MS = 200;

export interface SafeSegmentFadeIn {
  /** Duration in seconds of the fade-in starting at t=0 (strictly before speech onset) */
  fadeInDurSec: number;
  /** Offset in seconds from segment start where the first detected spoken word starts */
  speechStartOffsetSec: number;
  /** Available pre-speech lead-in room in seconds before speech onset */
  preSpeechRoomSec: number;
  /** Whether a fade-in should be applied at all */
  applyFade: boolean;
}

export interface SafeSegmentFadeOut {
  /** Offset in seconds from segment start where the fade-out begins (>= last spoken word end) */
  fadeOutStartSec: number;
  /** Duration in seconds of the fade-out (0 if no post-speech room exists) */
  fadeOutDurSec: number;
  /** Offset in seconds from segment start where the final detected spoken word finishes */
  speechEndOffsetSec: number;
  /** Available audio room in seconds after the final detected spoken word */
  postSpeechRoomSec: number;
  /** Whether a fade-out should be applied at all */
  applyFade: boolean;
}

/**
 * Ensures a segment's end timestamp leaves enough vocal tail after the last
 * spoken word inside the segment so the final word is always fully heard
 * (both in browser preview and FFmpeg export), while strictly clamping before
 * the next spoken word so it never leaks into the clip.
 */
export function resolveAudibleSegmentEndSec(
  words: WordToken[],
  seg: ClipSegment,
  options?: {
    isLastSegment?: boolean;
    sourceDurationSec?: number | null;
    granularityHint?: TranscriptTimingGranularity | null;
    minTailSec?: number;
  },
): number {
  if (!Number.isFinite(seg.end_sec) || !Number.isFinite(seg.start_sec)) {
    return seg.end_sec;
  }
  // Never override an end timestamp that the user set manually
  if (seg.manual_end === true) {
    return seg.end_sec;
  }
  const inspection = inspectTranscriptTiming(words, options?.granularityHint);
  if (!inspection.isValid || words.length === 0) {
    return seg.end_sec;
  }

  let endIdx =
    typeof seg.end_word_idx === "number" &&
    seg.end_word_idx >= 0 &&
    seg.end_word_idx < words.length
      ? seg.end_word_idx
      : findWordSpanForRange(words, seg.start_sec, seg.end_sec).endIdx;

  if (endIdx === -1) return seg.end_sec;

  const lastWord = words[endIdx]!;
  const desiredTail =
    options?.minTailSec ?? (options?.isLastSegment ? 0.22 : 0.12);
  const desiredEnd = lastWord.e + desiredTail;

  if (seg.end_sec >= desiredEnd) {
    return seg.end_sec;
  }

  const nextWord = endIdx < words.length - 1 ? words[endIdx + 1]! : null;
  const maxByNextWord = nextWord
    ? Math.max(seg.end_sec, nextWord.s - 0.02)
    : desiredEnd;
  const maxBySource =
    typeof options?.sourceDurationSec === "number" &&
    Number.isFinite(options.sourceDurationSec) &&
    options.sourceDurationSec > 0
      ? options.sourceDurationSec
      : desiredEnd;

  const resolved = Math.min(desiredEnd, maxByNextWord, maxBySource);
  return Number(Math.max(seg.end_sec, resolved).toFixed(3));
}

/**
 * Computes a pre-speech fade-in envelope for a segment so that NO automatic fade-in
 * ever attenuates the opening consonant or syllable of the first spoken word.
 * Keeps fades very short (<= 12ms default, <= 20ms for explicit crossfades) and
 * places them strictly inside the pre-speech lead-in before `actualSpeechStartSec`
 * (or `firstWord.s`). If there is < 6ms of pre-speech silence, disables fade-in
 * completely to preserve the opening consonant at 100% volume.
 */
export function computeSafeSegmentFadeIn(
  words: WordToken[],
  seg: ClipSegment,
  options?: {
    desiredFadeInSec?: number;
    preSpeechBufferSec?: number;
    actualSpeechStartSec?: number | null;
    granularityHint?: TranscriptTimingGranularity | null;
  },
): SafeSegmentFadeIn {
  const segDur = Math.max(0, seg.end_sec - seg.start_sec);
  const desired = Math.min(0.025, Math.max(0, options?.desiredFadeInSec ?? 0.01));
  const hasAcousticStart =
    typeof options?.actualSpeechStartSec === "number" &&
    Number.isFinite(options.actualSpeechStartSec);
  const preSpeechBufferSec = Math.max(
    0,
    options?.preSpeechBufferSec ?? (hasAcousticStart ? 0.01 : 0.015),
  );

  if (segDur <= 0.15 || desired <= 0) {
    return {
      fadeInDurSec: 0,
      speechStartOffsetSec: 0,
      preSpeechRoomSec: 0,
      applyFade: false,
    };
  }

  let effectiveWordStartSec: number | null = hasAcousticStart
    ? options!.actualSpeechStartSec!
    : null;

  if (effectiveWordStartSec === null) {
    const inspection = inspectTranscriptTiming(words, options?.granularityHint);
    if (inspection.isValid && words.length > 0) {
      const startIdx =
        typeof seg.start_word_idx === "number" &&
        seg.start_word_idx >= 0 &&
        seg.start_word_idx < words.length
          ? seg.start_word_idx
          : findWordSpanForRange(words, seg.start_sec, seg.end_sec).startIdx;
      if (startIdx >= 0) {
        effectiveWordStartSec = words[startIdx]!.s;
      }
    }
  } else if (words.length > 0) {
    const startIdx =
      typeof seg.start_word_idx === "number" &&
      seg.start_word_idx >= 0 &&
      seg.start_word_idx < words.length
        ? seg.start_word_idx
        : findWordSpanForRange(words, seg.start_sec, seg.end_sec).startIdx;
    if (startIdx >= 0) {
      // Never assume speech starts later than the acoustic onset or the word start
      effectiveWordStartSec = Math.min(effectiveWordStartSec, words[startIdx]!.s);
    }
  }

  if (effectiveWordStartSec === null) {
    // Without known speech onset, only apply an inaudible 6ms anti-click ramp
    const safeDur = Math.min(0.006, desired, segDur * 0.1);
    return {
      fadeInDurSec: Number(safeDur.toFixed(3)),
      speechStartOffsetSec: 0,
      preSpeechRoomSec: 0,
      applyFade: safeDur >= 0.004,
    };
  }

  const speechStartOffsetSec = Math.min(
    segDur,
    Math.max(0, effectiveWordStartSec - seg.start_sec),
  );
  const preSpeechRoomSec = Math.max(0, speechStartOffsetSec - preSpeechBufferSec);

  if (preSpeechRoomSec < 0.006) {
    return {
      fadeInDurSec: 0,
      speechStartOffsetSec: Number(speechStartOffsetSec.toFixed(3)),
      preSpeechRoomSec: Number(preSpeechRoomSec.toFixed(3)),
      applyFade: false,
    };
  }

  const fadeInDurSec = Math.min(desired, preSpeechRoomSec);
  return {
    fadeInDurSec: Number(fadeInDurSec.toFixed(3)),
    speechStartOffsetSec: Number(speechStartOffsetSec.toFixed(3)),
    preSpeechRoomSec: Number(preSpeechRoomSec.toFixed(3)),
    applyFade: fadeInDurSec >= 0.006,
  };
}

/**
 * Computes a post-speech fade-out envelope for a segment so that NO automatic fade
 * ever becomes audible before the final detected spoken word finishes (including a
 * vocal-tail buffer to account for ASR end-timestamp lag and natural decay).
 * Keeps fades very short and strictly outside the final word. If pure post-speech
 * silence after that buffer is < 10ms, disables the fade-out completely.
 */
export function computeSafeSegmentFadeOut(
  words: WordToken[],
  seg: ClipSegment,
  options?: {
    desiredFadeOutSec?: number;
    postSpeechBufferSec?: number;
    actualSpeechEndSec?: number | null;
    granularityHint?: TranscriptTimingGranularity | null;
  },
): SafeSegmentFadeOut {
  const segDur = Math.max(0, seg.end_sec - seg.start_sec);
  const desired = Math.min(0.035, Math.max(0, options?.desiredFadeOutSec ?? 0.02));
  const hasAcousticEnd =
    typeof options?.actualSpeechEndSec === "number" &&
    Number.isFinite(options.actualSpeechEndSec);
  const vocalTailBufferSec = Math.max(
    0,
    options?.postSpeechBufferSec ?? (hasAcousticEnd ? 0.025 : 0.10),
  );

  if (segDur <= 0.15 || desired <= 0) {
    return {
      fadeOutStartSec: segDur,
      fadeOutDurSec: 0,
      speechEndOffsetSec: segDur,
      postSpeechRoomSec: 0,
      applyFade: false,
    };
  }

  const inspection = inspectTranscriptTiming(words, options?.granularityHint);
  if (!inspection.isValid) {
    // Without reliable word timings, do not apply an audible fade that could eat speech
    return {
      fadeOutStartSec: Number(segDur.toFixed(3)),
      fadeOutDurSec: 0,
      speechEndOffsetSec: Number(segDur.toFixed(3)),
      postSpeechRoomSec: 0,
      applyFade: false,
    };
  }

  // Honor pinned end_word_idx so extending end_sec into a Whisper-absorbed silence
  // never accidentally latches onto the next spoken word's timestamp.
  const endIdx =
    typeof seg.end_word_idx === "number" &&
    seg.end_word_idx >= 0 &&
    seg.end_word_idx < words.length
      ? seg.end_word_idx
      : findWordSpanForRange(words, seg.start_sec, seg.end_sec).endIdx;
  if (endIdx === -1) {
    const safeDur = Math.min(desired, segDur * 0.25);
    return {
      fadeOutStartSec: Number(Math.max(0, segDur - safeDur).toFixed(3)),
      fadeOutDurSec: Number(safeDur.toFixed(3)),
      speechEndOffsetSec: 0,
      postSpeechRoomSec: Number(segDur.toFixed(3)),
      applyFade: safeDur >= 0.015,
    };
  }

  const lastWord = words[endIdx]!;
  const effectiveWordEndSec = hasAcousticEnd
    ? Math.max(lastWord.e, options!.actualSpeechEndSec!)
    : lastWord.e;
  // Strictly anchor fade start AFTER the final spoken word (or measured acoustic speech stop)
  // plus vocal-tail safety buffer.
  const speechEndOffsetSec = Math.min(
    segDur,
    Math.max(0, effectiveWordEndSec - seg.start_sec),
  );
  const safeFadeFloorSec = Math.min(
    segDur,
    speechEndOffsetSec + vocalTailBufferSec,
  );
  const postSpeechRoomSec = Math.max(0, segDur - safeFadeFloorSec);

  if (postSpeechRoomSec < 0.01) {
    return {
      fadeOutStartSec: Number(segDur.toFixed(3)),
      fadeOutDurSec: 0,
      speechEndOffsetSec: Number(speechEndOffsetSec.toFixed(3)),
      postSpeechRoomSec: Number(postSpeechRoomSec.toFixed(3)),
      applyFade: false,
    };
  }

  const fadeOutDurSec = Math.min(desired, postSpeechRoomSec);
  const fadeOutStartSec = Math.max(safeFadeFloorSec, segDur - fadeOutDurSec);

  return {
    fadeOutStartSec: Number(fadeOutStartSec.toFixed(3)),
    fadeOutDurSec: Number(fadeOutDurSec.toFixed(3)),
    speechEndOffsetSec: Number(speechEndOffsetSec.toFixed(3)),
    postSpeechRoomSec: Number(postSpeechRoomSec.toFixed(3)),
    applyFade: fadeOutDurSec >= 0.01,
  };
}

function normalizeToken(raw: string): string {
  return raw.replace(/^[^a-zA-Z0-9']+|[^a-zA-Z0-9']+$/g, "").toLowerCase();
}

export function clampCrossfadeMs(ms?: number | null): number {
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    return DEFAULT_AUDIO_CROSSFADE_MS;
  }
  return Math.min(
    MAX_AUDIO_CROSSFADE_MS,
    Math.max(MIN_AUDIO_CROSSFADE_MS, Math.round(ms)),
  );
}

export function normalizeCutTransitions(
  transitions: CutTransitionSetting[] | null | undefined,
  segmentCount: number,
): CutTransitionSetting[] {
  const maxJoinCount = Math.max(0, segmentCount - 1);
  if (maxJoinCount === 0 || !Array.isArray(transitions)) {
    return [];
  }
  const byIdx = new Map<number, CutTransitionSetting>();
  for (const t of transitions) {
    if (
      !t ||
      typeof t.cut_index !== "number" ||
      !Number.isInteger(t.cut_index) ||
      t.cut_index < 0 ||
      t.cut_index >= maxJoinCount
    ) {
      continue;
    }
    const mode: TransitionMode =
      t.mode === "audio_crossfade" ? "audio_crossfade" : "hard_cut";
    byIdx.set(t.cut_index, {
      cut_index: t.cut_index,
      mode,
      ...(mode === "audio_crossfade"
        ? { crossfade_ms: clampCrossfadeMs(t.crossfade_ms) }
        : {}),
    });
  }
  return Array.from(byIdx.values()).sort((a, b) => a.cut_index - b.cut_index);
}

export function getTransitionSettingForJoin(
  transitions: CutTransitionSetting[] | null | undefined,
  cutIndex: number,
): CutTransitionSetting {
  const found = transitions?.find((t) => t.cut_index === cutIndex);
  if (found && found.mode === "audio_crossfade") {
    return {
      cut_index: cutIndex,
      mode: "audio_crossfade",
      crossfade_ms: clampCrossfadeMs(found.crossfade_ms),
    };
  }
  return {
    cut_index: cutIndex,
    mode: "hard_cut",
  };
}

/**
 * Checks whether a timestamp slices inside a detected spoken word (beyond a small
 * 35ms edge tolerance) when reliable word-level timings exist.
 */
export function isMidWordBoundary(
  words: WordToken[],
  timeSec: number,
  edgeToleranceSec = 0.035,
): WordToken | null {
  for (const token of words) {
    if (!Number.isFinite(token.s) || !Number.isFinite(token.e)) continue;
    const dur = token.e - token.s;
    if (dur <= edgeToleranceSec * 2) continue;
    if (
      timeSec > token.s + edgeToleranceSec &&
      timeSec < token.e - edgeToleranceSec
    ) {
      return token;
    }
  }
  return null;
}

/**
 * Validates that segment boundaries are inside the source, in valid order (start < end),
 * and checks whether any cut slices through a detected spoken word when word timings are reliable.
 */
export function validateClipSegmentsForTransitions(
  words: WordToken[],
  segments: ClipSegment[],
  options?: {
    sourceDurationSec?: number | null;
    granularityHint?: TranscriptTimingGranularity | null;
  },
): ClipSegmentsValidationResult {
  const inspection = inspectTranscriptTiming(words, options?.granularityHint);
  const errors: string[] = [];
  const midWordCutIndices: number[] = [];

  if (!Array.isArray(segments) || segments.length === 0) {
    return {
      valid: false,
      timingValid: inspection.isValid,
      granularity: inspection.granularity,
      errors: ["Clip must contain at least one segment."],
      midWordCutIndices,
    };
  }

  const maxDur =
    typeof options?.sourceDurationSec === "number" &&
    Number.isFinite(options.sourceDurationSec) &&
    options.sourceDurationSec > 0
      ? options.sourceDurationSec
      : null;

  segments.forEach((seg, idx) => {
    if (!Number.isFinite(seg.start_sec) || !Number.isFinite(seg.end_sec)) {
      errors.push(`Cut ${idx + 1} has non-finite timestamps.`);
      return;
    }
    if (seg.start_sec < 0) {
      errors.push(`Cut ${idx + 1} starts before 0s.`);
    }
    if (seg.end_sec <= seg.start_sec) {
      errors.push(`Cut ${idx + 1} end must be after start.`);
    }
    if (maxDur !== null && seg.end_sec > maxDur + 0.25) {
      errors.push(
        `Cut ${idx + 1} ends after source duration (${maxDur.toFixed(2)}s).`,
      );
    }

    if (inspection.isValid && inspection.granularity === "word") {
      if (
        isMidWordBoundary(words, seg.start_sec) ||
        isMidWordBoundary(words, seg.end_sec)
      ) {
        midWordCutIndices.push(idx);
      }
    }
  });

  return {
    valid: errors.length === 0,
    timingValid: inspection.isValid,
    granularity: inspection.granularity,
    errors,
    midWordCutIndices,
  };
}

/**
 * Computes bounds that restore a natural breath pause (up to 0.45s) at the end or start
 * of a segment without bleeding into the adjacent spoken word.
 * Returns null if no pause exists to restore or timing is unreliable.
 */
export function computeRestorePauseBounds(
  words: WordToken[],
  seg: ClipSegment,
  side: "start" | "end",
  options?: {
    sourceDurationSec?: number | null;
    granularityHint?: TranscriptTimingGranularity | null;
    maxRestoreSec?: number;
  },
): { startSec: number; endSec: number; startMs: number; endMs: number } | null {
  const inspection = inspectTranscriptTiming(words, options?.granularityHint);
  if (!inspection.isValid || words.length === 0) return null;

  const { startIdx, endIdx } = findWordSpanForRange(
    words,
    seg.start_sec,
    seg.end_sec,
  );
  if (startIdx === -1 || endIdx === -1) return null;

  const maxRestoreSec = Math.min(0.8, Math.max(0.15, options?.maxRestoreSec ?? 0.42));
  const maxMediaEnd =
    typeof options?.sourceDurationSec === "number" &&
    Number.isFinite(options.sourceDurationSec) &&
    options.sourceDurationSec > 0
      ? options.sourceDurationSec
      : words[words.length - 1]!.e + maxRestoreSec;

  if (side === "end") {
    const lastWord = words[endIdx]!;
    const nextWord = endIdx < words.length - 1 ? words[endIdx + 1]! : null;
    const availableUntil = nextWord
      ? Math.max(seg.end_sec, nextWord.s - 0.03)
      : Math.min(maxMediaEnd, lastWord.e + maxRestoreSec);
    const targetEnd = Math.min(
      availableUntil,
      maxMediaEnd,
      lastWord.e + maxRestoreSec,
    );
    if (targetEnd <= seg.end_sec + 0.08) {
      return null;
    }
    const startSec = Number(seg.start_sec.toFixed(3));
    const endSec = Number(targetEnd.toFixed(3));
    return {
      startSec,
      endSec,
      startMs: Math.round(startSec * 1000),
      endMs: Math.round(endSec * 1000),
    };
  }

  // side === "start"
  const firstWord = words[startIdx]!;
  const prevWord = startIdx > 0 ? words[startIdx - 1]! : null;
  const availableFrom = prevWord
    ? Math.min(seg.start_sec, prevWord.e + 0.03)
    : Math.max(0, firstWord.s - maxRestoreSec);
  const targetStart = Math.max(
    0,
    availableFrom,
    firstWord.s - maxRestoreSec,
  );
  if (targetStart >= seg.start_sec - 0.08) {
    return null;
  }
  const startSec = Number(targetStart.toFixed(3));
  const endSec = Number(seg.end_sec.toFixed(3));
  return {
    startSec,
    endSec,
    startMs: Math.round(startSec * 1000),
    endMs: Math.round(endSec * 1000),
  };
}

/**
 * Evaluates a join between two adjacent segments (`outgoingSeg` -> `incomingSeg`).
 * Treats automatic smoothing as an advisory suggestion, never a guarantee.
 */
export function evaluateSegmentTransition(
  words: WordToken[],
  outgoingSeg: ClipSegment,
  incomingSeg: ClipSegment,
  cutIndex: number,
  options?: {
    sourceDurationSec?: number | null;
    granularityHint?: TranscriptTimingGranularity | null;
    contextWindowSec?: number;
  },
): SegmentTransitionEvaluation {
  const inspection = inspectTranscriptTiming(words, options?.granularityHint);
  const sourceGapSec = Number(
    Math.abs(incomingSeg.start_sec - outgoingSeg.end_sec).toFixed(3),
  );

  if (!inspection.isValid) {
    return {
      cutIndex,
      status: "unverified",
      granularity: inspection.granularity,
      timingValid: false,
      timingReason:
        inspection.reason ??
        "Transcript timing is missing or unreliable — review this transition manually.",
      issues: [
        {
          code: "unreliable_timing",
          severity: "review",
          label: "Transition unverified (missing/unreliable timing)",
          detail:
            inspection.reason ??
            "Original cut boundaries were kept without automatic smoothing. Audition manually before exporting.",
        },
      ],
      recommendedMode: "hard_cut",
      recommendedCrossfadeMs: DEFAULT_AUDIO_CROSSFADE_MS,
      outgoingTailText: "",
      outgoingExcludedAfterText: "",
      incomingExcludedBeforeText: "",
      incomingHeadText: "",
      sourceGapSec,
      canRestoreOutgoingPause: false,
    };
  }

  const contextWindowSec = options?.contextWindowSec ?? 6;
  const outCtx = buildClipReviewContext(
    words,
    outgoingSeg.start_sec,
    outgoingSeg.end_sec,
    {
      contextWindowSec,
      sourceDurationSec: options?.sourceDurationSec,
      granularityHint: inspection.granularity,
    },
  );
  const inCtx = buildClipReviewContext(
    words,
    incomingSeg.start_sec,
    incomingSeg.end_sec,
    {
      contextWindowSec,
      sourceDurationSec: options?.sourceDurationSec,
      granularityHint: inspection.granularity,
    },
  );

  const outgoingTailText = outCtx.selected.words
    .slice(-10)
    .map((w) => w.w)
    .join(" ");
  const outgoingExcludedAfterText = outCtx.afterContext.words
    .slice(0, 8)
    .map((w) => w.w)
    .join(" ");
  const incomingExcludedBeforeText = inCtx.beforeContext.words
    .slice(-8)
    .map((w) => w.w)
    .join(" ");
  const incomingHeadText = inCtx.selected.words
    .slice(0, 10)
    .map((w) => w.w)
    .join(" ");

  const issues: TransitionIssue[] = [];

  // 1. Mid-word cut check (when reliable word-level timings exist)
  if (inspection.granularity === "word") {
    const slicedOut = isMidWordBoundary(words, outgoingSeg.end_sec);
    const slicedIn = isMidWordBoundary(words, incomingSeg.start_sec);
    if (slicedOut || slicedIn) {
      issues.push({
        code: "mid_word_cut",
        severity: "review",
        label: "Cut slices inside a spoken word",
        detail: slicedOut
          ? `Cut ${cutIndex + 1} ends mid-word on "${slicedOut.w}".`
          : `Cut ${cutIndex + 2} starts mid-word on "${slicedIn!.w}".`,
        suggestedAction: slicedOut
          ? "extend_outgoing_sentence"
          : "extend_incoming_preceding_sentence",
      });
    }
  }

  // 2. Mid-sentence outgoing / incoming checks
  if (
    inspection.granularity === "word" &&
    outCtx.selected.startIdx !== -1 &&
    outCtx.selected.endIdx !== -1
  ) {
    const outScore = scoreBoundaryCandidate(
      words,
      outCtx.selected.startIdx,
      outCtx.selected.endIdx,
    );
    const hasOutCutoff = outScore.penalties.some(
      (p) =>
        p.startsWith("end_before_thought_finished") ||
        p.startsWith("end_on_clause_punctuation") ||
        p.startsWith("end_dangling_") ||
        p.startsWith("end_continues_into_next_clause") ||
        p.startsWith("end_unresolved_setup"),
    );
    if (hasOutCutoff) {
      issues.push({
        code: "mid_sentence_out",
        severity: "review",
        label: `Cut ${cutIndex + 1} may end mid-sentence`,
        detail: `Ends on "${outCtx.selected.words[outCtx.selected.words.length - 1]?.w ?? ""}" before a natural sentence pause.`,
        suggestedAction: "extend_outgoing_sentence",
      });
    }
  }

  // 3. Incoming segment context & setup check
  const inReview = evaluateClipContextReview(
    words,
    incomingSeg.start_sec,
    incomingSeg.end_sec,
    {
      contextWindowSec: 10,
      sourceDurationSec: options?.sourceDurationSec,
      granularityHint: inspection.granularity,
    },
  );
  const inCutoff = inReview.warnings.find((w) => w.code === "cutoff_start");
  if (inCutoff) {
    issues.push({
      code: "mid_sentence_in",
      severity: "review",
      label: `Cut ${cutIndex + 2} may start mid-sentence`,
      detail: inCutoff.detail,
      suggestedAction: "extend_incoming_preceding_sentence",
    });
  }
  const inMissingSetup = inReview.warnings.find(
    (w) =>
      w.code === "response_or_continuation_start" ||
      w.code === "unresolved_reference" ||
      w.code === "setup_outside_start",
  );
  if (inMissingSetup) {
    issues.push({
      code: "missing_setup_in",
      severity: "review",
      label: `Cut ${cutIndex + 2} may need setup context`,
      detail: inMissingSetup.detail,
      suggestedAction: "extend_incoming_preceding_sentence",
    });
  }

  // 4. Repeated take check (overlapping opening words between outgoing tail & incoming head)
  const outTailNorms = outCtx.selected.words
    .slice(-5)
    .map((w) => normalizeToken(w.w))
    .filter(Boolean);
  const inHeadNorms = inCtx.selected.words
    .slice(0, 5)
    .map((w) => normalizeToken(w.w))
    .filter(Boolean);
  if (outTailNorms.length >= 2 && inHeadNorms.length >= 2) {
    const outPhrase = outTailNorms.slice(-3).join(" ");
    const inPhrase = inHeadNorms.slice(0, 3).join(" ");
    const repeatedBigram =
      outTailNorms.slice(-2).join(" ") === inHeadNorms.slice(0, 2).join(" ");
    if (outPhrase === inPhrase || repeatedBigram) {
      issues.push({
        code: "repeated_take",
        severity: "review",
        label: "Possible repeated take across the cut",
        detail: `Cut ${cutIndex + 2} repeats words from the end of Cut ${cutIndex + 1}.`,
      });
    }
  }

  // 5. Abrupt audio / room-tone jump vs intentional topic change
  const canRestoreOutgoingPause =
    computeRestorePauseBounds(words, outgoingSeg, "end", {
      sourceDurationSec: options?.sourceDurationSec,
      granularityHint: inspection.granularity,
    }) !== null;

  const isDistantJump = sourceGapSec >= 12;
  const hasTightOutgoingEdge =
    outCtx.selected.endIdx !== -1 &&
    outgoingSeg.end_sec - words[outCtx.selected.endIdx]!.e < 0.08;
  const hasTightIncomingEdge =
    inCtx.selected.startIdx !== -1 &&
    words[inCtx.selected.startIdx]!.s - incomingSeg.start_sec < 0.04;

  let recommendedMode: TransitionMode = "hard_cut";
  if (isDistantJump && (hasTightOutgoingEdge || hasTightIncomingEdge)) {
    recommendedMode = "audio_crossfade";
    issues.push({
      code: "abrupt_audio_jump",
      severity: "info",
      label: "Distant jump — short audio crossfade may smooth room tone",
      detail: `Jumps ${Math.round(sourceGapSec)}s across the source with tight speech edges. A short 80ms audio crossfade can soften clicks without adding a video fade.`,
      suggestedAction: "use_audio_crossfade",
    });
  } else if (isDistantJump && issues.length === 0) {
    issues.push({
      code: "topic_change",
      severity: "info",
      label: "Intentional topic jump",
      detail: `Clean cut jumping ${Math.round(sourceGapSec)}s forward. Keep as a crisp hard cut unless audio tone shifts.`,
      suggestedAction: "use_hard_cut",
    });
  }

  const hasReviewIssue = issues.some((i) => i.severity === "review");
  return {
    cutIndex,
    status: hasReviewIssue ? "review" : "clean",
    granularity: inspection.granularity,
    timingValid: true,
    issues,
    recommendedMode,
    recommendedCrossfadeMs: DEFAULT_AUDIO_CROSSFADE_MS,
    outgoingTailText,
    outgoingExcludedAfterText,
    incomingExcludedBeforeText,
    incomingHeadText,
    sourceGapSec,
    canRestoreOutgoingPause,
  };
}

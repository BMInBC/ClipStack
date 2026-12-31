import { expandToCompleteSentenceBounds } from "./boundary-scorer.js";
import type { ClipTitleOptions } from "./clip-titles.js";
import {
  type ContextReviewWarning,
  evaluateClipContextReview,
} from "./context-review.js";
import { type TargetPlatform, UNIFIED_MAX_CLIP_SEC } from "./platforms.js";
import type { ClipReviewFlag } from "./timeline.js";
import type { ClipCategory, ClipSegment, WordToken } from "./types.js";

export interface SentenceUnit {
  /** Stable sentence identifier sent to the LLM, e.g. "S0001". */
  id: string;
  /** 0-based position in the full transcript's sentence list. */
  index: number;
  startSec: number;
  endSec: number;
  startWordIdx: number;
  endWordIdx: number;
  text: string;
  speakerId?: string;
}

export interface ParsedTopic {
  /** Stable topic identifier, e.g. "T1". */
  id: string;
  label: string;
  variants: string[];
}

export type TopicCoverageStatus =
  | "found"
  | "not_found"
  | "over_limit"
  | "unprocessed";

export interface TopicCoverageEntry {
  id: string;
  label: string;
  status: TopicCoverageStatus;
}

export type ChunkStatus = "completed" | "failed" | "retrying";

export interface PipelineChunkRecord {
  index: number;
  startId: string;
  endId: string;
  status: ChunkStatus;
  error?: string;
}

export interface VideoProfile {
  videoType: string;
  speakers: string[];
  mainTopics: string[];
  summary: string;
}

export type RejectedCandidateStage =
  | "extract_validation"
  | "teaser_cold_open"
  | "sponsor_read"
  | "dedupe"
  | "judge"
  | "unrelated_ideas"
  | "rejudge"
  | "payoff_extension"
  | "overlap_with_kept"
  | "same_point_duplicate"
  | "remix_validation"
  | "remix_review"
  | "remix_judge"
  | "remix_overlap";

export interface RejectedCandidateRecord {
  stage: RejectedCandidateStage;
  kind: "single" | "remix";
  id: string;
  title: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  reason: string;
}

export interface ExtractedCandidate {
  id: string;
  startId: string;
  endId: string;
  startWordIdx: number;
  endWordIdx: number;
  startSec: number;
  endSec: number;
  topicIds: string[];
  category?: ClipCategory;
  title: string;
  why: string;
  openingQuote: string;
  text: string;
  sourceChunkIdx: number;
  /** Advisory flag set when Step 3 opening repair could not resolve an unclear opening. */
  openingFlag?: string;
}

export type JudgeVerdict = "keep" | "fix" | "reject";

export type JudgeRatingSource =
  | "judge"
  | "judge_partial_default"
  | "default_fallback";

export interface JudgedCandidate extends ExtractedCandidate {
  verdict: JudgeVerdict;
  hook: number | null;
  standalone: number | null;
  payoff: number | null;
  relevance: number | null;
  bestPlatform: TargetPlatform;
  judgeReason: string;
  /** Null when all dimensions were missing/unscored (default_fallback). */
  editorialScore: number | null;
  titleOptions?: ClipTitleOptions | null;
  judgeSource?: JudgeRatingSource;
  scoreIsDefault?: boolean;
  defaultedFields?: string[];
  singleIdea?: boolean;
  selfContained?: boolean;
  thesis?: string;
  reviewFlags?: ClipReviewFlag[];
  rawRatings?: {
    hook: unknown;
    standalone: unknown;
    payoff: unknown;
    relevance: unknown;
  };
}

const MIN_TAIL_PAD_SEC = 0.22;
const HEAD_PAD_SEC = 0.10;
const MIN_CLEAN_END_GAP_SEC = 0.06;
const PREFERRED_CLEAN_END_GAP_SEC = 0.15;

/**
 * Scales maximum clip count with video duration (no minimum count).
 * Example: <=20m -> 8, 30m -> 9, 60m -> 12, 86–90m -> 15, 120m -> 18, >=140m -> 20.
 * `custom_prompt` keeps a floor of 15 so multi-topic lists are not truncated.
 */
export function computeMaxClipsForDuration(
  durationSec: number,
  lens?: string | null,
): number {
  const safeMin =
    Number.isFinite(durationSec) && durationSec > 0 ? durationSec / 60 : 0;
  const scaled = Math.min(20, Math.max(8, Math.round(6 + safeMin / 10)));
  if (lens === "custom_prompt") {
    return Math.max(15, scaled);
  }
  return scaled;
}

/**
 * Formats a 0-based index into a fixed-width sentence ID like "S0001".
 */
export function formatSentenceId(index: number): string {
  return `S${String(index + 1).padStart(4, "0")}`;
}

export interface UnpunctuatedWindow {
  startWordIdx: number;
  endWordIdx: number;
  terminalPunctCount: number;
  wordCount: number;
}

const PUNCT_ABBREVIATIONS = new Set([
  "mr.",
  "mrs.",
  "ms.",
  "dr.",
  "prof.",
  "sr.",
  "jr.",
  "st.",
  "vs.",
  "etc.",
  "e.g.",
  "i.e.",
  "u.s.",
  "u.k.",
  "inc.",
  "ltd.",
  "no.",
]);

function isRealTerminalWord(raw: string): boolean {
  const trimmed = raw.trim();
  if (!/[.!?]["')\]]*$/.test(trimmed)) return false;
  const cleaned = trimmed.replace(/["')\]]+$/g, "").toLowerCase();
  return !PUNCT_ABBREVIATIONS.has(cleaned);
}

/**
 * Slides a window across word-level tokens to detect local unpunctuated stretches
 * (even when the overall transcript or chunk average looks punctuated).
 * Merges overlapping flagged windows into contiguous spans.
 */
export function findUnpunctuatedWindows(
  words: WordToken[],
  opts?: {
    windowWords?: number;
    strideWords?: number;
    minTerminalMarks?: number;
    minWords?: number;
  },
): UnpunctuatedWindow[] {
  if (!Array.isArray(words) || words.length === 0) return [];
  if (words.some((w) => w.granularity === "segment")) return [];

  const windowWords = Math.max(15, opts?.windowWords ?? 60);
  const strideWords = Math.max(10, opts?.strideWords ?? 45);
  const minTerminalMarks = Math.max(1, opts?.minTerminalMarks ?? 2);
  const minWords = Math.max(10, opts?.minWords ?? 30);

  if (words.length < minWords) return [];

  const flagged: UnpunctuatedWindow[] = [];
  const checkWindow = (start: number, endInclusive: number) => {
    const count = endInclusive - start + 1;
    if (count < minWords) return;
    let marks = 0;
    for (let i = start; i <= endInclusive; i += 1) {
      if (isRealTerminalWord(words[i]!.w)) {
        marks += 1;
      }
    }
    if (marks < minTerminalMarks) {
      flagged.push({
        startWordIdx: start,
        endWordIdx: endInclusive,
        terminalPunctCount: marks,
        wordCount: count,
      });
    }
  };

  if (words.length <= windowWords) {
    checkWindow(0, words.length - 1);
  } else {
    let start = 0;
    while (start < words.length) {
      const end = Math.min(words.length - 1, start + windowWords - 1);
      checkWindow(start, end);
      if (end >= words.length - 1) break;
      start += strideWords;
    }
  }

  if (flagged.length <= 1) return flagged;

  // Merge overlapping or adjacent flagged windows into contiguous spans
  const merged: UnpunctuatedWindow[] = [];
  for (const win of flagged) {
    const prev = merged[merged.length - 1];
    if (prev && win.startWordIdx <= prev.endWordIdx + 1) {
      prev.endWordIdx = Math.max(prev.endWordIdx, win.endWordIdx);
      prev.wordCount = prev.endWordIdx - prev.startWordIdx + 1;
      let marks = 0;
      for (let i = prev.startWordIdx; i <= prev.endWordIdx; i += 1) {
        if (isRealTerminalWord(words[i]!.w)) marks += 1;
      }
      prev.terminalPunctCount = marks;
    } else {
      merged.push({ ...win });
    }
  }

  return merged;
}

function normalizeTokenForWordCheck(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9']+/g, "")
    .trim();
}

/**
 * Applies LLM-restored punctuation to `[startWordIdx..endWordIdx]` ONLY when
 * the restored token list has the exact same word count and exact same words
 * in the exact same order (ignoring case and punctuation).
 * Preserves every `WordToken` timestamp, speakerId, and granularity untouched.
 */
export function applyPunctuationRestorationSafely(
  originalWords: WordToken[],
  startWordIdx: number,
  endWordIdx: number,
  restoredText: string,
): { words: WordToken[]; applied: boolean; reason?: string } {
  if (
    startWordIdx < 0 ||
    endWordIdx < startWordIdx ||
    endWordIdx >= originalWords.length
  ) {
    return {
      words: originalWords,
      applied: false,
      reason: "invalid_word_range",
    };
  }

  const expectedCount = endWordIdx - startWordIdx + 1;
  const restoredTokens = restoredText
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);

  if (restoredTokens.length !== expectedCount) {
    return {
      words: originalWords,
      applied: false,
      reason: `word_count_mismatch:${restoredTokens.length}!=${expectedCount}`,
    };
  }

  for (let i = 0; i < expectedCount; i += 1) {
    const origNorm = normalizeTokenForWordCheck(originalWords[startWordIdx + i]!.w);
    const nextNorm = normalizeTokenForWordCheck(restoredTokens[i]!);
    if (origNorm !== nextNorm) {
      return {
        words: originalWords,
        applied: false,
        reason: `word_mismatch_at_${i}:${origNorm}!=${nextNorm}`,
      };
    }
  }

  const nextWords = originalWords.slice();
  for (let i = 0; i < expectedCount; i += 1) {
    const orig = originalWords[startWordIdx + i]!;
    nextWords[startWordIdx + i] = {
      ...orig,
      w: restoredTokens[i]!,
    };
  }

  return { words: nextWords, applied: true };
}

/**
 * Converts word-level (or segment-level) transcript tokens into stable,
 * code-indexed sentence units. Timestamps always come directly from `words`.
 */
export function buildSentenceUnits(words: WordToken[]): SentenceUnit[] {
  if (!Array.isArray(words) || words.length === 0) return [];

  const units: SentenceUnit[] = [];
  let startIdx = 0;

  const flush = (endIdx: number) => {
    if (endIdx < startIdx) return;
    const first = words[startIdx]!;
    const last = words[endIdx]!;
    const text = words
      .slice(startIdx, endIdx + 1)
      .map((w) => w.w.trim())
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) {
      startIdx = endIdx + 1;
      return;
    }
    const index = units.length;
    const unit: SentenceUnit = {
      id: formatSentenceId(index),
      index,
      startSec: Number(Math.max(0, first.s).toFixed(3)),
      endSec: Number(Math.max(first.s + 0.05, last.e).toFixed(3)),
      startWordIdx: startIdx,
      endWordIdx: endIdx,
      text,
      ...(first.speakerId ? { speakerId: first.speakerId } : {}),
    };
    units.push(unit);
    startIdx = endIdx + 1;
  };

  for (let i = 0; i < words.length; i += 1) {
    const token = words[i]!;
    const nextToken = words[i + 1];
    const len = i - startIdx + 1;

    if (!nextToken) {
      flush(i);
      break;
    }

    const speakerChanged =
      Boolean(token.speakerId || nextToken.speakerId) &&
      token.speakerId !== nextToken.speakerId;
    const endsSentence = /[.!?]["')\]]*$/.test(token.w.trim());
    const pauseGap = nextToken.s - token.e;
    const hasClausePunct = /[,;:]["')\]]*$/.test(token.w.trim());
    const isSegmentGranularity = token.granularity === "segment";
    const isBareNumber = /^\d+$/.test(token.w.trim());
    const nextLooksLikePhraseContinuation = /^[a-z0-9]/.test(nextToken.w.trim());

    const softBreak =
      len >= 42 &&
      !isBareNumber &&
      (pauseGap >= 0.15 || hasClausePunct || !nextLooksLikePhraseContinuation);
    const hardBreak = len >= 60 && !(isBareNumber && nextLooksLikePhraseContinuation);

    const shouldBreak =
      isSegmentGranularity ||
      speakerChanged ||
      endsSentence ||
      pauseGap >= 0.7 ||
      (pauseGap >= 0.5 && len >= 12) ||
      (hasClausePunct && len >= 32) ||
      softBreak ||
      hardBreak ||
      len >= 72;

    if (shouldBreak) {
      flush(i);
    }
  }

  return units;
}

/**
 * Formats sentence units for LLM prompts: `[S0042] text` or `[S0042][A] text`.
 */
export function formatSentenceUnitsForPrompt(sentences: SentenceUnit[]): string {
  return sentences
    .map((s) =>
      s.speakerId ? `[${s.id}][${s.speakerId}] ${s.text}` : `[${s.id}] ${s.text}`,
    )
    .join("\n");
}

/**
 * Chunks sentence units by character budget (proxy for token budget) strictly
 * on sentence boundaries, with time-based overlap so stories spanning a chunk
 * edge stay intact.
 */
export function chunkSentenceUnits(
  sentences: SentenceUnit[],
  opts?: { maxChars?: number; overlapSec?: number },
): SentenceUnit[][] {
  if (sentences.length === 0) return [];
  const maxChars = Math.max(1500, opts?.maxChars ?? 7500);
  const overlapSec = Math.max(0, opts?.overlapSec ?? 120);

  const lineLens = sentences.map(
    (s) =>
      (s.speakerId ? `[${s.id}][${s.speakerId}] ${s.text}` : `[${s.id}] ${s.text}`)
        .length + 1,
  );
  const totalLen = lineLens.reduce((a, b) => a + b, 0);
  if (totalLen <= maxChars) {
    return [sentences];
  }

  const chunks: SentenceUnit[][] = [];
  let start = 0;

  while (start < sentences.length) {
    let end = start;
    let chars = 0;

    while (end < sentences.length) {
      const nextLen = lineLens[end]!;
      if (end > start && chars + nextLen > maxChars) break;
      chars += nextLen;
      end += 1;
    }

    chunks.push(sentences.slice(start, end));
    if (end >= sentences.length) break;

    // Back up for overlap (capped at ~30% of chunk length so progress always advances fast)
    const chunkEndSec = sentences[end - 1]!.endSec;
    const overlapTargetSec = chunkEndSec - overlapSec;
    const maxOverlapChars = Math.floor(maxChars * 0.3);
    let nextStart = end;
    let overlapChars = 0;

    while (nextStart - 1 > start) {
      const prev = sentences[nextStart - 1]!;
      if (prev.endSec < overlapTargetSec) break;
      const prevLen = lineLens[nextStart - 1]!;
      if (overlapChars + prevLen > maxOverlapChars) break;
      overlapChars += prevLen;
      nextStart -= 1;
    }

    // Guarantee forward progress even if a single sentence exceeds maxChars
    start = nextStart > start ? nextStart : end;
  }

  return chunks;
}

function computeSafeEndSecBeforeNextWord(
  lastWord: WordToken,
  nextWord: WordToken | undefined,
  maxSource: number,
  tailPadSec: number,
): number {
  const paddedEnd = Math.min(maxSource, lastWord.e + tailPadSec);
  if (!nextWord) {
    return Number(Math.max(lastWord.e, paddedEnd).toFixed(3));
  }
  const gap = nextWord.s - lastWord.e;
  if (gap > 0.02) {
    // Genuine gap: add tail padding but strictly stop >= 20ms before the next word.
    return Number(Math.min(paddedEnd, nextWord.s - 0.02).toFixed(3));
  }
  if (gap > 0) {
    // Tiny positive gap (<= 20ms): stop at the midpoint so last sound finishes without bleeding.
    const mid = lastWord.e + gap * 0.5;
    return Number(Math.min(maxSource, mid).toFixed(3));
  }
  // Zero or negative Whisper gap: never add tail padding past lastWord.e.
  return Number(Math.min(maxSource, lastWord.e).toFixed(3));
}

/**
 * Collects sentences within the next `lookaheadSec` (default 30s) after `endSentIdx`
 * so ending selection can check whether a stronger payoff lands right afterward.
 */
export function collectLookaheadSentences(
  sentences: SentenceUnit[],
  endSentIdx: number,
  lookaheadSec = 30,
): SentenceUnit[] {
  if (endSentIdx < 0 || endSentIdx >= sentences.length - 1) return [];
  const endSec = sentences[endSentIdx]!.endSec;
  const maxEndSec = endSec + Math.max(5, lookaheadSec);
  const out: SentenceUnit[] = [];
  for (let i = endSentIdx + 1; i < sentences.length; i += 1) {
    const s = sentences[i]!;
    if (s.startSec > maxEndSec) break;
    out.push(s);
    if (s.endSec >= maxEndSec) break;
  }
  return out;
}

const LEADING_FILLER_CONNECTORS = new Set(["and", "but", "so"]);
const SPOKEN_FILLER_TOKENS = new Set(["um", "uh", "uhh", "umm", "erm", "er", "ah"]);
const BARE_THIRD_PERSON_PRONOUNS = new Set([
  "he",
  "she",
  "they",
  "them",
  "him",
  "her",
  "it",
]);
const SELF_CONTAINED_DEMONSTRATIVE_SECOND = new Set([
  "is",
  "was",
  "are",
  "were",
  "will",
  "would",
  "can",
  "could",
  "should",
  "means",
]);
const NON_NOUN_AFTER_DEMONSTRATIVE = new Set([
  "changed",
  "ruined",
  "broke",
  "failed",
  "worked",
  "works",
  "happened",
  "makes",
  "made",
  "caused",
  "helped",
  "saved",
  "killed",
  "stopped",
  "started",
  "went",
  "came",
  "turned",
  "showed",
  "proved",
  "took",
  "gave",
  "got",
  "did",
  "does",
  "said",
  "told",
  "was",
  "were",
  "had",
  "has",
  "have",
  "can",
  "could",
  "will",
  "would",
  "should",
  "doesn't",
  "didn't",
  "isn't",
  "wasn't",
  "won't",
  "can't",
  "don't",
]);

function normSimple(raw: string): string {
  return raw.toLowerCase().replace(/^[^a-z0-9']+|[^a-z0-9']+$/g, "");
}

/**
 * Smart check for genuinely unexplained opening references:
 * - NOT every "this" or "that" is unexplained (e.g. "this book...", "this is how...",
 *   "that's why...", "these three habits..." are self-contained!).
 * - Flags bare third-person pronouns ("he/she/they/it...") and bare demonstrative +
 *   past/action verb ("that ruined...", "this changed...") when there's prior context.
 */
export function detectUnexplainedOpeningReference(
  words: WordToken[],
  startWordIdx: number,
  endWordIdx: number,
): string | null {
  if (startWordIdx <= 0 || startWordIdx > endWordIdx || !words[startWordIdx]) {
    return null;
  }
  const firstRaw = words[startWordIdx]!.w;
  const first = normSimple(firstRaw);
  const second = startWordIdx + 1 <= endWordIdx ? normSimple(words[startWordIdx + 1]!.w) : "";
  const third = startWordIdx + 2 <= endWordIdx ? normSimple(words[startWordIdx + 2]!.w) : "";

  if (BARE_THIRD_PERSON_PRONOUNS.has(first)) {
    // Allow idiomatic "it's/it is" intro frames like "It is crazy how..." / "It's time to..."
    if (first === "it" && (second === "is" || second === "takes")) {
      return null;
    }
    return `Starts with unexplained pronoun "${firstRaw}"`;
  }

  if (first === "that's" || first === "thats") {
    if (second === "why" || second === "how" || second === "what" || second === "the") {
      return null;
    }
    return `Starts with unclear reference "${firstRaw}"`;
  }

  if (first === "this" || first === "that" || first === "these" || first === "those") {
    // Self-contained cataphoric openers: "This is how...", "This is why...", "This is what..."
    if (
      (first === "this" || first === "that") &&
      SELF_CONTAINED_DEMONSTRATIVE_SECOND.has(second) &&
      ["how", "why", "what", "the", "a", "an", "where", "when", "my", "your", "one"].includes(third)
    ) {
      return null;
    }
    // Bare demonstrative + verb (e.g. "That ruined...", "This changed...") lacks a referent
    if (second && NON_NOUN_AFTER_DEMONSTRATIVE.has(second)) {
      return `Starts with unexplained "${firstRaw} ${words[startWordIdx + 1]!.w}"`;
    }
    // Demonstrative + noun ("This book...", "That mistake...", "These three rules...") is clear!
    return null;
  }

  return null;
}

export interface ClipRepairResult {
  startWordIdx: number;
  endWordIdx: number;
  startSec: number;
  endSec: number;
  text: string;
  droppedLeadingConnector: boolean;
  droppedLeadingMetaSentence: boolean;
  trimmedTrailingPrompt: boolean;
  extendedBackSentences: number;
  extendedEnd: boolean;
  flaggedForJudge: boolean;
  openingFlag?: string;
  remainingWarnings: ContextReviewWarning[];
}

const LEADING_FILLER_PHRASES = [
  ["yeah", "i", "mean"],
  ["yes", "i", "mean"],
  ["well", "i", "mean"],
  ["and", "so", "yeah"],
  ["yeah", "so"],
  ["and", "so"],
  ["but", "yeah"],
  ["so", "yeah"],
  ["i", "mean"],
  ["you", "know"],
  ["okay", "so"],
  ["alright", "so"],
  ["well", "so"],
  ["all", "right"],
  ["so", "look"],
  ["yeah", "look"],
];

const STANDALONE_LEADING_FILLERS = new Set([
  "um",
  "uh",
  "uhh",
  "umm",
  "erm",
  "er",
  "ah",
  "yeah",
  "yep",
  "yes",
  "okay",
  "alright",
  "well",
  "and",
  "but",
  "so",
  "right",
]);

const META_OPENING_SENTENCE_RE =
  /^(?:hey\s+(?:guys|everyone|folks|fam|all)\b|welcome\s+(?:back\s+)?to\b|thanks?\s+(?:so\s+much\s+)?for\s+(?:having|joining|being)\b|great\s+question\b|that'?s\s+a\s+great\s+question\b|for\s+(?:people|anyone|everyone|those)\s+(?:listening|watching)\s+(?:at\s+home|right\s+now)\b|before\s+we\s+(?:dive|jump|get)\s+(?:in|into)\b)/i;

const TRAILING_INTERVIEWER_PROMPT_RE =
  /^(?:can\s+you\s+(?:give\s+(?:me|us)\s+an?\s+example|share|explain|talk\s+(?:me|us)\s+through|tell\s+(?:me|us)|walk\s+(?:me|us)\s+through|elaborate|unpack)|tell\s+(?:me|us)\s+(?:more|about)|talk\s+(?:me|us)\s+through|how\s+did\s+that\s+(?:go|happen|work)|what\s+happened\s+next|what\s+do\s+you\s+mean(?:\s+by\s+that)?|why\s+is\s+that|really|right|yeah|true|for\s+sure|totally|interesting|wow|amazing|love\s+that|that'?s\s+(?:so\s+)?(?:true|crazy|wild|amazing|awesome|cool|great|interesting))[.!?\s]*$/i;

const TRAILING_AGREEMENT_TAG_RE =
  /^(?:yeah|yep|yes|right|true|totally|for\s+sure|absolutely|exactly|100%|that'?s\s+crazy|that'?s\s+true|so\s+true|love\s+it|i\s+love\s+that|fair\s+enough|makes\s+sense|you\s+know)[.!?\s]*$/i;

/**
 * Deterministic opening & ending repair pass:
 * 1) Drops leading spoken filler phrases ("yeah, I mean", "and so", "you know", etc.)
 *    and pure host/audience meta opening remarks when the remaining clip stays valid.
 * 2) Extends backward up to `maxBackSentences` (default 3) sentences when the
 *    opening relies on a genuinely unexplained pronoun/demonstrative, respecting
 *    `maxDurationSec`. If still unclear, sets `flaggedForJudge: true`.
 * 3) Trims trailing short interviewer follow-up prompts ("Can you give me an example?")
 *    and tiny trailing agreement tags when remaining duration stays >= `minDurationSec`.
 * 4) Ensures endings never stop mid-sentence (respecting `maxDurationSec`).
 * 5) Re-checks `evaluateClipContextReview` after repair so warnings only reflect
 *    issues that could not be repaired.
 */
export function repairClipOpeningAndEnding(
  words: WordToken[],
  sentences: SentenceUnit[],
  startWordIdx: number,
  endWordIdx: number,
  opts?: {
    maxBackSentences?: number;
    maxDurationSec?: number;
    minDurationSec?: number;
    sourceDurationSec?: number | null;
    /** When false, skips multi-word lead-in phrases, meta openings, and trailing prompt trimming. */
    enhanced?: boolean;
  },
): ClipRepairResult {
  const enhanced = opts?.enhanced !== false;
  const maxBackSentences = Math.max(0, opts?.maxBackSentences ?? 3);
  const maxDurationSec = opts?.maxDurationSec ?? UNIFIED_MAX_CLIP_SEC;
  const minDurationSec = opts?.minDurationSec ?? 10;
  const maxSource =
    typeof opts?.sourceDurationSec === "number" &&
    Number.isFinite(opts.sourceDurationSec) &&
    opts.sourceDurationSec > 0
      ? opts.sourceDurationSec
      : words.length > 0
        ? words[words.length - 1]!.e + MIN_TAIL_PAD_SEC
        : 0;

  let sIdx = Math.max(0, Math.min(words.length - 1, startWordIdx));
  let eIdx = Math.max(sIdx, Math.min(words.length - 1, endWordIdx));
  let droppedLeadingConnector = false;
  let droppedLeadingMetaSentence = false;
  let trimmedTrailingPrompt = false;
  let extendedBackSentences = 0;
  let extendedEnd = false;

  const findSentenceIndex = (wIdx: number) => {
    for (let i = 0; i < sentences.length; i += 1) {
      const sent = sentences[i]!;
      if (wIdx >= sent.startWordIdx && wIdx <= sent.endWordIdx) return i;
    }
    return -1;
  };

  // 1a) Drop leading pure meta/audience/host remark sentence(s) (up to 2)
  for (let pass = 0; enhanced && pass < 2; pass += 1) {
    const sentIdx = findSentenceIndex(sIdx);
    const sent = sentIdx >= 0 ? sentences[sentIdx] : undefined;
    if (!sent || sent.endWordIdx >= eIdx) break;
    const sentText = sent.text.trim();
    if (!META_OPENING_SENTENCE_RE.test(sentText)) break;
    const nextSent = sentences[sentIdx + 1];
    if (!nextSent || nextSent.startWordIdx > eIdx) break;
    const remainingDur = words[eIdx]!.e - words[nextSent.startWordIdx]!.s;
    if (remainingDur < minDurationSec) break;
    sIdx = nextSent.startWordIdx;
    droppedLeadingMetaSentence = true;
  }

  // 1b) Drop leading spoken filler phrases & connectors repeatedly until first real claim/subject
  let advancedLead = true;
  let leadGuard = 0;
  while (advancedLead && leadGuard < (enhanced ? 6 : 1) && sIdx < eIdx) {
    advancedLead = false;
    leadGuard += 1;
    // Try multi-word filler phrases first
    for (const phrase of enhanced ? LEADING_FILLER_PHRASES : []) {
      if (sIdx + phrase.length >= eIdx) continue;
      const matches = phrase.every(
        (tok, idx) => normSimple(words[sIdx + idx]!.w) === tok,
      );
      if (!matches) continue;
      const after = sIdx + phrase.length;
      const afterNorm = normSimple(words[after]!.w);
      const remainingDur = words[eIdx]!.e - words[after]!.s;
      if (
        remainingDur >= minDurationSec &&
        afterNorm.length > 0 &&
        !["to", "of", "for", "with", "from", "by", "at", "in", "on", "or"].includes(afterNorm)
      ) {
        sIdx = after;
        droppedLeadingConnector = true;
        advancedLead = true;
        break;
      }
    }
    if (advancedLead) continue;

    // Single leading filler or connector ("um", "uh", "yeah", "well", "and", "but", "so")
    const firstTok = normSimple(words[sIdx]!.w);
    if (
      SPOKEN_FILLER_TOKENS.has(firstTok) ||
      LEADING_FILLER_CONNECTORS.has(firstTok) ||
      (enhanced && STANDALONE_LEADING_FILLERS.has(firstTok))
    ) {
      // Only strip "right" / "yeah" / "well" when punctuated or followed by another word (never break "Right now...")
      if (
        (firstTok === "right" || firstTok === "yes") &&
        !/[,.;!?]$/.test(words[sIdx]!.w.trim())
      ) {
        break;
      }
      const after = sIdx + 1;
      const afterNorm = after <= eIdx ? normSimple(words[after]!.w) : "";
      const remainingDur = after <= eIdx ? words[eIdx]!.e - words[after]!.s : 0;
      if (
        remainingDur >= minDurationSec &&
        afterNorm.length > 0 &&
        !["to", "of", "for", "with", "from", "by", "at", "in", "on", "or", "is", "are", "was", "were"].includes(afterNorm)
      ) {
        sIdx = after;
        droppedLeadingConnector = true;
        advancedLead = true;
      }
    }
  }

  // 2) Extend backward up to maxBackSentences (default 3) for genuinely unexplained references
  let openingFlag = detectUnexplainedOpeningReference(words, sIdx, eIdx);
  if (openingFlag && maxBackSentences > 0) {
    let sentIdx = findSentenceIndex(sIdx);
    let steps = 0;
    while (openingFlag && sentIdx > 0 && steps < maxBackSentences) {
      const prevSent = sentences[sentIdx - 1]!;
      const candStartWordIdx = prevSent.startWordIdx;
      const candDur = words[eIdx]!.e - words[candStartWordIdx]!.s;
      if (candDur > maxDurationSec) {
        break;
      }
      sIdx = candStartWordIdx;
      sentIdx -= 1;
      steps += 1;
      extendedBackSentences += 1;
      openingFlag = detectUnexplainedOpeningReference(words, sIdx, eIdx);
    }
  }

  // 3) Ensure ending never stops mid-sentence (within maxDurationSec)
  const expanded = expandToCompleteSentenceBounds(words, sIdx, eIdx, {
    maxBackWords: 0,
    maxForwardWords: 45,
  });
  if (expanded.endIdx > eIdx) {
    const candDur = words[expanded.endIdx]!.e - words[sIdx]!.s;
    if (candDur <= maxDurationSec) {
      eIdx = expanded.endIdx;
      extendedEnd = true;
    }
  }

  // 3b) Trim trailing short interviewer follow-up prompts / agreement tags (up to 2 sentences)
  for (let pass = 0; enhanced && pass < 2; pass += 1) {
    const endSentIdx = findSentenceIndex(eIdx);
    const endSent = endSentIdx >= 0 ? sentences[endSentIdx] : undefined;
    if (!endSent || endSent.startWordIdx <= sIdx) break;
    const endText = endSent.text.trim();
    const wordCount = endText.split(/\s+/).filter(Boolean).length;
    const isShortQuestionPrompt =
      wordCount <= 14 &&
      /\?["')\]]*$/.test(endText) &&
      TRAILING_INTERVIEWER_PROMPT_RE.test(endText);
    const isShortAgreement =
      wordCount <= 5 && TRAILING_AGREEMENT_TAG_RE.test(endText);
    if (!isShortQuestionPrompt && !isShortAgreement) break;
    const prevEndWordIdx = endSent.startWordIdx - 1;
    if (prevEndWordIdx <= sIdx) break;
    const remainingDur = words[prevEndWordIdx]!.e - words[sIdx]!.s;
    if (remainingDur < minDurationSec) break;
    eIdx = prevEndWordIdx;
    trimmedTrailingPrompt = true;
  }

  const firstWord = words[sIdx]!;
  const prevWord = sIdx > 0 ? words[sIdx - 1] : undefined;
  const minHeadStart = prevWord
    ? Math.min(firstWord.s, Math.max(0, prevWord.e))
    : 0;
  const startSec = Number(
    Math.max(minHeadStart, firstWord.s - HEAD_PAD_SEC).toFixed(3),
  );
  const lastWord = words[eIdx]!;
  const nextWord = eIdx + 1 < words.length ? words[eIdx + 1] : undefined;
  const endSec = computeSafeEndSecBeforeNextWord(
    lastWord,
    nextWord,
    maxSource,
    MIN_TAIL_PAD_SEC,
  );

  // 4) Re-check context warnings AFTER repair so only unrepairable issues remain
  const review = evaluateClipContextReview(words, startSec, endSec, {
    contextWindowSec: 10,
    sourceDurationSec: opts?.sourceDurationSec,
    targetMaxDurationSec: maxDurationSec,
  });

  const text = words
    .slice(sIdx, eIdx + 1)
    .map((w) => w.w.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

  return {
    startWordIdx: sIdx,
    endWordIdx: eIdx,
    startSec,
    endSec,
    text,
    droppedLeadingConnector,
    droppedLeadingMetaSentence,
    trimmedTrailingPrompt,
    extendedBackSentences,
    extendedEnd,
    flaggedForJudge: Boolean(openingFlag),
    ...(openingFlag ? { openingFlag } : {}),
    remainingWarnings: review.warnings,
  };
}

export interface TokenCorrectionEntry {
  index: number;
  corrected: string;
  uncertain?: boolean;
}

/**
 * Applies 1-to-1 token corrections strictly by word index so timestamps never shift.
 * Uncertain corrections leave the spoken word untouched and set `uncertain: true`
 * + `suggestedCorrection` for user review instead of guessing.
 */
export function applyTranscriptCorrectionsSafely(
  words: WordToken[],
  corrections: TokenCorrectionEntry[],
): { words: WordToken[]; appliedCount: number; flaggedCount: number } {
  if (!Array.isArray(corrections) || corrections.length === 0 || words.length === 0) {
    return { words, appliedCount: 0, flaggedCount: 0 };
  }

  const next = words.slice();
  let appliedCount = 0;
  let flaggedCount = 0;

  for (const c of corrections) {
    if (
      !c ||
      !Number.isInteger(c.index) ||
      c.index < 0 ||
      c.index >= next.length ||
      typeof c.corrected !== "string"
    ) {
      continue;
    }
    const clean = c.corrected.replace(/\s+/g, " ").trim();
    // Strictly 1-to-1 single token only so word count & timestamps never shift
    if (!clean || clean.includes(" ")) continue;
    const orig = next[c.index]!;
    if (clean === orig.w) continue;

    if (c.uncertain) {
      next[c.index] = {
        ...orig,
        uncertain: true,
        suggestedCorrection: clean,
      };
      flaggedCount += 1;
    } else {
      next[c.index] = {
        ...orig,
        w: clean,
      };
      appliedCount += 1;
    }
  }

  return { words: next, appliedCount, flaggedCount };
}

/**
 * Resolves model-returned sentence IDs strictly from code-side timestamps.
 * Rejects unknown IDs, reversed ranges, and durations outside [minSec, maxSec].
 * When `preferCleanEndGap` is enabled and the selected end sentence has no gap
 * before the next spoken word, checks nearby sentence boundaries (forward first,
 * then backward) for a cleaner pause within [minSec, maxSec].
 */
export function resolveSentenceRangeToClipTimes(
  sentenceMap: Map<string, SentenceUnit>,
  words: WordToken[],
  startId: string,
  endId: string,
  opts?: {
    minSec?: number;
    maxSec?: number;
    sourceDurationSec?: number;
    allowedIds?: Set<string>;
    preferCleanEndGap?: boolean;
    sentences?: SentenceUnit[];
  },
): {
  startWordIdx: number;
  endWordIdx: number;
  startSec: number;
  endSec: number;
  text: string;
  endId?: string;
  endGapSec?: number | null;
  shiftedEndId?: boolean;
} | null {
  const normStart = startId.trim().toUpperCase();
  const normEnd = endId.trim().toUpperCase();
  if (opts?.allowedIds && (!opts.allowedIds.has(normStart) || !opts.allowedIds.has(normEnd))) {
    return null;
  }

  const startSent = sentenceMap.get(normStart);
  let endSent = sentenceMap.get(normEnd);
  if (!startSent || !endSent) return null;
  if (endSent.index < startSent.index) return null;

  const startWordIdx = startSent.startWordIdx;
  const firstWord = words[startWordIdx];
  if (!firstWord) return null;

  const prevWord = startWordIdx > 0 ? words[startWordIdx - 1] : undefined;
  const minHeadStart = prevWord
    ? Math.min(firstWord.s, Math.max(0, prevWord.e))
    : 0;
  const startSec = Number(
    Math.max(minHeadStart, firstWord.s - HEAD_PAD_SEC).toFixed(3),
  );

  const minSec = opts?.minSec ?? 12;
  const maxSec = opts?.maxSec ?? 140;

  const evalEndSent = (candidate: SentenceUnit) => {
    const lastWord = words[candidate.endWordIdx];
    if (!lastWord) return null;
    const nextWord =
      candidate.endWordIdx + 1 < words.length
        ? words[candidate.endWordIdx + 1]
        : undefined;
    const maxSource =
      opts?.sourceDurationSec && opts.sourceDurationSec > 0
        ? opts.sourceDurationSec
        : lastWord.e + MIN_TAIL_PAD_SEC;
    const endSec = computeSafeEndSecBeforeNextWord(
      lastWord,
      nextWord,
      maxSource,
      MIN_TAIL_PAD_SEC,
    );
    const gapSec = nextWord
      ? Number((nextWord.s - lastWord.e).toFixed(3))
      : null;
    return {
      sent: candidate,
      endWordIdx: candidate.endWordIdx,
      endSec,
      gapSec,
      dur: endSec - startSec,
    };
  };

  let chosen = evalEndSent(endSent);
  if (!chosen) return null;
  let shiftedEndId = false;

  const orderedSentences =
    opts?.sentences ??
    Array.from(sentenceMap.values()).sort((a, b) => a.index - b.index);

  if (
    opts?.preferCleanEndGap &&
    chosen.gapSec !== null &&
    chosen.gapSec < MIN_CLEAN_END_GAP_SEC
  ) {
    // Prefer nearby sentence endings (+1..+2 forward first to finish the thought,
    // then -1..-2 backward) that have a genuine pause before the next spoken word.
    const offsets = [1, 2, -1, -2];
    let bestClean: ReturnType<typeof evalEndSent> = null;
    for (const offset of offsets) {
      const targetIdx = endSent.index + offset;
      if (targetIdx < startSent.index || targetIdx >= orderedSentences.length) {
        continue;
      }
      const candSent = orderedSentences[targetIdx];
      if (!candSent) continue;
      if (opts.allowedIds && !opts.allowedIds.has(candSent.id)) continue;
      const evaluated = evalEndSent(candSent);
      if (!evaluated) continue;
      if (!Number.isFinite(evaluated.dur) || evaluated.dur < minSec || evaluated.dur > maxSec) {
        continue;
      }
      const hasPreferredGap =
        evaluated.gapSec === null || evaluated.gapSec >= PREFERRED_CLEAN_END_GAP_SEC;
      const hasCleanGap =
        evaluated.gapSec === null || evaluated.gapSec >= MIN_CLEAN_END_GAP_SEC;
      if (hasPreferredGap) {
        bestClean = evaluated;
        break;
      }
      if (hasCleanGap && !bestClean) {
        bestClean = evaluated;
      }
    }
    if (bestClean) {
      chosen = bestClean;
      endSent = bestClean.sent;
      shiftedEndId = true;
    }
  }

  if (!Number.isFinite(chosen.dur) || chosen.dur < minSec || chosen.dur > maxSec) {
    return null;
  }

  const endWordIdx = chosen.endWordIdx;
  const text = words
    .slice(startWordIdx, endWordIdx + 1)
    .map((w) => w.w.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

  return {
    startWordIdx,
    endWordIdx,
    startSec,
    endSec: chosen.endSec,
    text,
    endId: endSent.id,
    endGapSec: chosen.gapSec,
    shiftedEndId,
  };
}

/**
 * Merges overlapping candidate ranges (keeping the union of matched topic IDs)
 * so duplicate hits across overlapped chunks collapse cleanly into one candidate.
 */
export function dedupeOverlappingCandidates<
  T extends {
    startSec: number;
    endSec: number;
    topicIds: string[];
    title: string;
    why: string;
  },
>(candidates: T[], iouThreshold = 0.5): T[] {
  if (candidates.length <= 1) return [...candidates];

  const sorted = [...candidates].sort(
    (a, b) => a.startSec - b.startSec || b.endSec - a.endSec,
  );
  const kept: T[] = [];

  for (const cand of sorted) {
    const matchIdx = kept.findIndex((existing) => {
      const inter = Math.max(
        0,
        Math.min(existing.endSec, cand.endSec) -
          Math.max(existing.startSec, cand.startSec),
      );
      if (inter <= 0) return false;
      const union =
        Math.max(existing.endSec, cand.endSec) -
        Math.min(existing.startSec, cand.startSec);
      const minDur = Math.min(
        existing.endSec - existing.startSec,
        cand.endSec - cand.startSec,
      );
      const iou = union > 0 ? inter / union : 0;
      const containment = minDur > 0 ? inter / minDur : 0;
      return iou >= iouThreshold || containment >= 0.78;
    });

    if (matchIdx === -1) {
      kept.push({ ...cand, topicIds: Array.from(new Set(cand.topicIds)) });
      continue;
    }

    const existing = kept[matchIdx]!;
    const mergedTopics = Array.from(
      new Set([...existing.topicIds, ...cand.topicIds]),
    );
    const existingDur = existing.endSec - existing.startSec;
    const candDur = cand.endSec - cand.startSec;
    const winner = candDur > existingDur ? cand : existing;
    kept[matchIdx] = {
      ...winner,
      topicIds: mergedTopics,
    };
  }

  return kept;
}

/**
 * Normalizes a judge verdict score (1–5 on each rubric dimension) into a
 * transparent 0–100 editorial score (never claims predictive virality).
 */
export function computeEditorialScoreFromRubric(scores: {
  hook: number;
  standalone: number;
  payoff: number;
  relevance: number;
}): number {
  const clamp5 = (n: number) =>
    Number.isFinite(n) ? Math.min(5, Math.max(1, n)) : 3;
  const sum =
    clamp5(scores.hook) +
    clamp5(scores.standalone) +
    clamp5(scores.payoff) +
    clamp5(scores.relevance);
  return Math.round((sum / 20) * 100);
}

/**
 * Computes a 0–100 editorial score strictly from genuinely scored (1–5)
 * dimensions. Returns `null` when no dimensions were validly scored so an
 * unscored clip is never silently treated as a 60.
 */
export function computePartialEditorialScore(scores: {
  hook: number | null;
  standalone: number | null;
  payoff: number | null;
  relevance: number | null;
}): number | null {
  const valid = [
    scores.hook,
    scores.standalone,
    scores.payoff,
    scores.relevance,
  ].filter(
    (v): v is number =>
      typeof v === "number" && Number.isFinite(v) && v >= 1 && v <= 5,
  );
  if (valid.length === 0) return null;
  const sum = valid.reduce((acc, v) => acc + v, 0);
  return Math.round((sum / (valid.length * 5)) * 100);
}

/**
 * Normalizes a free-text clip category into one of the five supported auto-lens
 * categories (`hook`, `advice`, `contrarian`, `story`, `answer`).
 */
export function normalizeClipCategory(
  raw: string | null | undefined,
): ClipCategory | undefined {
  const low = (raw ?? "").trim().toLowerCase().replace(/[_-]+/g, " ");
  if (!low) return undefined;
  if (/\b(hook|hooks|best hook|opener|opening)\b/.test(low)) return "hook";
  if (/\b(advice|tip|tips|actionable|how to|tutorial|framework|lesson|guide)\b/.test(low)) {
    return "advice";
  }
  if (/\b(contrarian|hot take|myth|unpopular|counter|debate|opinion)\b/.test(low)) {
    return "contrarian";
  }
  if (/\b(story|stories|anecdote|personal|journey|narrative|experience)\b/.test(low)) {
    return "story";
  }
  if (/\b(answer|answers|q&a|qa|response|explanation|insight)\b/.test(low)) {
    return "answer";
  }
  return undefined;
}

function candidatesOverlap(
  a: { startSec: number; endSec: number },
  b: { startSec: number; endSec: number },
): boolean {
  const inter = Math.max(
    0,
    Math.min(a.endSec, b.endSec) - Math.max(a.startSec, b.startSec),
  );
  if (inter <= 0) return false;
  const minDur = Math.min(a.endSec - a.startSec, b.endSec - b.startSec);
  const containment = minDur > 0 ? inter / minDur : 0;
  return containment >= 0.25 || inter >= 5;
}

/**
 * Checks whether two clips (single-segment or multi-segment remixes) repeat
 * meaningful source material (more than `minOverlapRatio` of the shorter
 * overlapping segment or more than `minOverlapSec` seconds).
 */
export function doSegmentSetsOverlap(
  a: Array<{ start_sec: number; end_sec: number }>,
  b: Array<{ start_sec: number; end_sec: number }>,
  opts?: { minOverlapRatio?: number; minOverlapSec?: number },
): boolean {
  const minRatio = opts?.minOverlapRatio ?? 0.2;
  const minSec = opts?.minOverlapSec ?? 4;
  for (const sa of a) {
    const durA = Math.max(0, sa.end_sec - sa.start_sec);
    for (const sb of b) {
      const inter = Math.max(
        0,
        Math.min(sa.end_sec, sb.end_sec) - Math.max(sa.start_sec, sb.start_sec),
      );
      if (inter <= 0) continue;
      const durB = Math.max(0, sb.end_sec - sb.start_sec);
      const minDur = Math.min(durA, durB);
      if (inter >= minSec || (minDur > 0 && inter / minDur >= minRatio)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Eliminates repeated material across BOTH singles and remixes in a single pass.
 * Competes clips strictly on editorialScore (on ties or within `singleTieMargin`,
 * prefers the clean single clip over a stitched remix), ensuring zero overlapping
 * segments or shared remix moment IDs across kept clips.
 */
export function suppressCrossClipMaterialDuplicates<
  TSingle extends {
    id: string;
    title: string;
    startSec: number;
    endSec: number;
    editorialScore: number | null;
    payoff: number | null;
  },
  TRemix extends {
    title: string;
    segments: ClipSegment[];
    momentIds: string[];
    editorialScore?: number | null;
    payoff?: number | null;
    totalSec: number;
  },
>(params: {
  singles: TSingle[];
  remixes: TRemix[];
  allowRemixOverlapWithSingles?: boolean;
  singleTieMargin?: number;
  minOverlapRatio?: number;
  minOverlapSec?: number;
}): {
  keptSingles: TSingle[];
  keptRemixes: TRemix[];
  rejected: RejectedCandidateRecord[];
} {
  const {
    singles,
    remixes,
    allowRemixOverlapWithSingles = false,
    singleTieMargin = 4,
    minOverlapRatio = 0.2,
    minOverlapSec = 4,
  } = params;

  type PoolItem =
    | {
        kind: "single";
        item: TSingle;
        segments: Array<{ start_sec: number; end_sec: number }>;
        momentIds: Set<string>;
        score: number;
        payoff: number;
        startSec: number;
      }
    | {
        kind: "remix";
        item: TRemix;
        segments: Array<{ start_sec: number; end_sec: number }>;
        momentIds: Set<string>;
        score: number;
        payoff: number;
        startSec: number;
      };

  const pool: PoolItem[] = [];
  for (const s of singles) {
    pool.push({
      kind: "single",
      item: s,
      segments: [{ start_sec: s.startSec, end_sec: s.endSec }],
      momentIds: new Set<string>(),
      score: s.editorialScore ?? -1,
      payoff: s.payoff ?? -1,
      startSec: s.startSec,
    });
  }
  for (const r of remixes) {
    const startSec =
      r.segments.length > 0
        ? Math.min(...r.segments.map((seg) => seg.start_sec))
        : 0;
    pool.push({
      kind: "remix",
      item: r,
      segments: r.segments,
      momentIds: new Set(r.momentIds.map((m) => m.trim().toUpperCase())),
      score: r.editorialScore ?? -1,
      payoff: r.payoff ?? -1,
      startSec,
    });
  }

  pool.sort((a, b) => {
    const scoreDiff = b.score - a.score;
    if (Math.abs(scoreDiff) <= singleTieMargin && a.kind !== b.kind) {
      return a.kind === "single" ? -1 : 1;
    }
    if (scoreDiff !== 0) return scoreDiff;
    if (b.payoff !== a.payoff) return b.payoff - a.payoff;
    return a.startSec - b.startSec;
  });

  const keptPool: PoolItem[] = [];
  const rejected: RejectedCandidateRecord[] = [];

  for (const cand of pool) {
    const conflict = keptPool.find((k) => {
      if (allowRemixOverlapWithSingles && k.kind !== cand.kind) return false;
      if (cand.kind === "remix" && k.kind === "remix") {
        for (const id of cand.momentIds) {
          if (k.momentIds.has(id)) return true;
        }
      }
      return doSegmentSetsOverlap(k.segments, cand.segments, {
        minOverlapRatio,
        minOverlapSec,
      });
    });

    if (!conflict) {
      keptPool.push(cand);
      continue;
    }

    const startSec =
      cand.segments.length > 0
        ? Math.min(...cand.segments.map((s) => s.start_sec))
        : 0;
    const endSec =
      cand.segments.length > 0
        ? Math.max(...cand.segments.map((s) => s.end_sec))
        : 0;
    const durationSec = Number(
      cand.segments
        .reduce((sum, s) => sum + Math.max(0, s.end_sec - s.start_sec), 0)
        .toFixed(1),
    );
    rejected.push({
      stage: cand.kind === "remix" ? "remix_overlap" : "overlap_with_kept",
      kind: cand.kind,
      id: cand.kind === "single" ? cand.item.id : cand.item.momentIds.join("+"),
      title: cand.item.title,
      startSec,
      endSec,
      durationSec,
      reason: `Repeated material already used in ${conflict.kind} clip "${conflict.item.title}".`,
    });
  }

  const keptSingles = keptPool
    .filter((p): p is Extract<PoolItem, { kind: "single" }> => p.kind === "single")
    .map((p) => p.item)
    .sort((a, b) => a.startSec - b.startSec);

  const keptRemixes = keptPool
    .filter((p): p is Extract<PoolItem, { kind: "remix" }> => p.kind === "remix")
    .map((p) => p.item)
    .sort((a, b) => (b.editorialScore ?? -1) - (a.editorialScore ?? -1));

  return { keptSingles, keptRemixes, rejected };
}

function judgeSourceRank(c: JudgedCandidate): number {
  if (c.judgeSource === "default_fallback" || c.editorialScore === null) return 2;
  if (c.judgeSource === "judge_partial_default" || c.scoreIsDefault) return 1;
  return 0;
}

/**
 * Selects passing candidates for the `auto` lens with no minimum count:
 * 1) Keeps ONLY candidates with verdict !== "reject" (returns [] if none pass).
 * 2) Removes post-judge overlapping duplicates (keeping the higher-scoring one).
 * 3) Ranks genuinely scored clips ahead of partial defaults ahead of unscored
 *    fallbacks, favours category variety, and distributes ties / fallbacks
 *    across video sections so later sections of long videos get fair coverage.
 */
export function selectAutoClipsWithVariety(params: {
  judged: JudgedCandidate[];
  maxTotal: number;
}): JudgedCandidate[] {
  const { judged, maxTotal } = params;
  if (maxTotal <= 0) return [];

  const passing = judged
    .filter((c) => c.verdict !== "reject")
    .sort(
      (a, b) =>
        judgeSourceRank(a) - judgeSourceRank(b) ||
        (b.editorialScore ?? -1) - (a.editorialScore ?? -1) ||
        (b.payoff ?? -1) - (a.payoff ?? -1) ||
        a.startSec - b.startSec,
    );

  if (passing.length === 0) return [];

  const selected: JudgedCandidate[] = [];
  const selectedIds = new Set<string>();
  const categoryCounts = new Map<string, number>();
  const sectionCounts = new Map<number, number>();

  const catKey = (c: JudgedCandidate) => c.category ?? "uncategorized";
  const canPick = (c: JudgedCandidate) =>
    !selectedIds.has(c.id) && !selected.some((s) => candidatesOverlap(s, c));
  const recordPick = (c: JudgedCandidate) => {
    const key = catKey(c);
    selected.push(c);
    selectedIds.add(c.id);
    categoryCounts.set(key, (categoryCounts.get(key) ?? 0) + 1);
    sectionCounts.set(c.sourceChunkIdx, (sectionCounts.get(c.sourceChunkIdx) ?? 0) + 1);
  };

  // Pass 1: one top non-overlapping clip per distinct category (ordered by best score)
  const categoriesByBestScore: string[] = [];
  const seenCategories = new Set<string>();
  for (const cand of passing) {
    const key = catKey(cand);
    if (!seenCategories.has(key)) {
      seenCategories.add(key);
      categoriesByBestScore.push(key);
    }
  }

  for (const key of categoriesByBestScore) {
    if (selected.length >= maxTotal) break;
    const eligible = passing.filter((c) => catKey(c) === key && canPick(c));
    if (eligible.length === 0) continue;
    eligible.sort(
      (a, b) =>
        judgeSourceRank(a) - judgeSourceRank(b) ||
        (b.editorialScore ?? -1) - (a.editorialScore ?? -1) ||
        (sectionCounts.get(a.sourceChunkIdx) ?? 0) -
          (sectionCounts.get(b.sourceChunkIdx) ?? 0) ||
        (b.payoff ?? -1) - (a.payoff ?? -1) ||
        a.startSec - b.startSec,
    );
    recordPick(eligible[0]!);
  }

  // Pass 2: fill remaining slots favouring scored clips, least-represented
  // categories, highest score, and least-represented sections on ties.
  while (selected.length < maxTotal) {
    const remaining = passing.filter(canPick);
    if (remaining.length === 0) break;

    remaining.sort((a, b) => {
      const ca = categoryCounts.get(catKey(a)) ?? 0;
      const cb = categoryCounts.get(catKey(b)) ?? 0;
      const sa = sectionCounts.get(a.sourceChunkIdx) ?? 0;
      const sb = sectionCounts.get(b.sourceChunkIdx) ?? 0;
      return (
        judgeSourceRank(a) - judgeSourceRank(b) ||
        ca - cb ||
        (b.editorialScore ?? -1) - (a.editorialScore ?? -1) ||
        sa - sb ||
        (b.payoff ?? -1) - (a.payoff ?? -1) ||
        a.startSec - b.startSec
      );
    });

    recordPick(remaining[0]!);
  }

  selected.sort((a, b) => a.startSec - b.startSec);
  return selected;
}

/**
 * Selects final clips strictly in code:
 * 1) Best non-rejected clip for each requested topic first (guaranteeing coverage).
 * 2) Fill remaining slots up to `maxTotal` by editorial score.
 * Reports exact missing-topic reasons (`not_found`, `over_limit`, `unprocessed`).
 */
export function selectClipsWithTopicCoverage(params: {
  judged: JudgedCandidate[];
  topics: ParsedTopic[];
  maxTotal: number;
  hasFailedChunks?: boolean;
}): {
  selected: JudgedCandidate[];
  coverage: TopicCoverageEntry[];
} {
  const { judged, topics, maxTotal, hasFailedChunks = false } = params;
  const approved = judged
    .filter((c) => c.verdict !== "reject")
    .sort(
      (a, b) =>
        judgeSourceRank(a) - judgeSourceRank(b) ||
        (b.editorialScore ?? -1) - (a.editorialScore ?? -1) ||
        (b.payoff ?? -1) - (a.payoff ?? -1) ||
        a.startSec - b.startSec,
    );

  const selected: JudgedCandidate[] = [];
  const selectedIds = new Set<string>();
  const coverage: TopicCoverageEntry[] = [];

  for (const topic of topics) {
    const matching = approved.filter((c) => c.topicIds.includes(topic.id));
    if (matching.length === 0) {
      coverage.push({
        id: topic.id,
        label: topic.label,
        status: hasFailedChunks ? "unprocessed" : "not_found",
      });
      continue;
    }

    const alreadyPicked = matching.find((c) => selectedIds.has(c.id));
    if (alreadyPicked) {
      coverage.push({ id: topic.id, label: topic.label, status: "found" });
      continue;
    }

    if (selected.length < maxTotal) {
      const best = matching[0]!;
      selected.push(best);
      selectedIds.add(best.id);
      coverage.push({ id: topic.id, label: topic.label, status: "found" });
    } else {
      coverage.push({ id: topic.id, label: topic.label, status: "over_limit" });
    }
  }

  for (const cand of approved) {
    if (selected.length >= maxTotal) break;
    if (selectedIds.has(cand.id)) continue;
    // Skip topics-only overflow if caller explicitly has topics and we already want clean coverage
    const overlapsPicked = selected.some(
      (s) =>
        Math.min(s.endSec, cand.endSec) - Math.max(s.startSec, cand.startSec) >
        Math.min(s.endSec - s.startSec, cand.endSec - cand.startSec) * 0.5,
    );
    if (overlapsPicked) continue;
    selected.push(cand);
    selectedIds.add(cand.id);
  }

  selected.sort((a, b) => a.startSec - b.startSec);
  return { selected, coverage };
}

export type RemixCutRole = "hook" | "support" | "payoff";

export interface RemixCut {
  momentId: string;
  role: RemixCutRole;
}

/**
 * Validates labeled remix cuts in play order:
 * - 2–4 cuts (configurable via minMoments/maxMoments)
 * - no duplicate moment IDs; every ID must exist in momentMap
 * - exactly one `hook` first, one `payoff` last, and `support` for any middle cuts
 * - non-overlapping in source media time
 * - total duration strictly within [minTotalSec, maxTotalSec] (35–95s by default)
 *
 * Preserves the exact play order (so out-of-chronological-order hooks work).
 */
export function validateLabeledRemixSelection(
  cuts: RemixCut[],
  momentMap: Map<
    string,
    {
      startSec: number;
      endSec: number;
      startWordIdx: number;
      endWordIdx: number;
    }
  >,
  opts?: {
    minMoments?: number;
    maxMoments?: number;
    minTotalSec?: number;
    maxTotalSec?: number;
  },
): ClipSegment[] | null {
  const minMoments = opts?.minMoments ?? 2;
  const maxMoments = opts?.maxMoments ?? 4;
  const minTotalSec = opts?.minTotalSec ?? 35;
  const maxTotalSec = opts?.maxTotalSec ?? 95;

  if (!Array.isArray(cuts) || cuts.length < minMoments || cuts.length > maxMoments) {
    return null;
  }

  // Enforce one hook first, one payoff last, and support for middle cuts.
  if (cuts[0]?.role !== "hook") return null;
  if (cuts[cuts.length - 1]?.role !== "payoff") return null;
  for (let i = 1; i < cuts.length - 1; i += 1) {
    if (cuts[i]?.role !== "support") return null;
  }

  const seen = new Set<string>();
  const resolved: ClipSegment[] = [];

  for (const cut of cuts) {
    const id = cut.momentId.trim().toUpperCase();
    if (!id || seen.has(id)) return null;
    seen.add(id);
    const m = momentMap.get(id);
    if (!m) return null;
    if (!Number.isFinite(m.startSec) || !Number.isFinite(m.endSec) || m.endSec <= m.startSec) {
      return null;
    }
    resolved.push({
      start_sec: m.startSec,
      end_sec: m.endSec,
      start_word_idx: m.startWordIdx,
      end_word_idx: m.endWordIdx,
    });
  }

  // Reject overlapping moments using a sorted copy (keep `resolved` in play order)
  const byTime = [...resolved].sort((a, b) => a.start_sec - b.start_sec);
  for (let i = 1; i < byTime.length; i += 1) {
    if (byTime[i]!.start_sec < byTime[i - 1]!.end_sec - 0.1) {
      return null;
    }
  }

  const totalSec = resolved.reduce(
    (sum, s) => sum + Math.max(0, s.end_sec - s.start_sec),
    0,
  );
  if (totalSec < minTotalSec || totalSec > maxTotalSec) {
    return null;
  }

  return resolved;
}

/**
 * Validates model-returned remix moment IDs and enforces 2–4 non-overlapping
 * moments within the total duration window (35–95s by default).
 */
export function validateRemixSelection(
  momentIds: string[],
  momentMap: Map<
    string,
    {
      startSec: number;
      endSec: number;
      startWordIdx: number;
      endWordIdx: number;
    }
  >,
  opts?: {
    minMoments?: number;
    maxMoments?: number;
    minTotalSec?: number;
    maxTotalSec?: number;
  },
): ClipSegment[] | null {
  const minMoments = opts?.minMoments ?? 2;
  const maxMoments = opts?.maxMoments ?? 4;
  const minTotalSec = opts?.minTotalSec ?? 30;
  const maxTotalSec = opts?.maxTotalSec ?? 105;

  const seen = new Set<string>();
  const resolved: ClipSegment[] = [];

  for (const rawId of momentIds) {
    const id = rawId.trim().toUpperCase();
    if (seen.has(id)) return null;
    seen.add(id);
    const m = momentMap.get(id);
    if (!m) return null;
    resolved.push({
      start_sec: m.startSec,
      end_sec: m.endSec,
      start_word_idx: m.startWordIdx,
      end_word_idx: m.endWordIdx,
    });
  }

  if (resolved.length < minMoments || resolved.length > maxMoments) {
    return null;
  }

  // Reject overlapping moments
  const byTime = [...resolved].sort((a, b) => a.start_sec - b.start_sec);
  for (let i = 1; i < byTime.length; i += 1) {
    if (byTime[i]!.start_sec < byTime[i - 1]!.end_sec - 0.1) {
      return null;
    }
  }

  const totalSec = resolved.reduce(
    (sum, s) => sum + Math.max(0, s.end_sec - s.start_sec),
    0,
  );
  if (totalSec < minTotalSec || totalSec > maxTotalSec) {
    return null;
  }

  return resolved;
}

/**
 * Fallback parser that extracts numbered/bulleted topics from a creator's
 * custom prompt purely in code (used if topic-parsing LLM call fails).
 */
export function parseTopicsFallback(customPrompt: string): ParsedTopic[] {
  const lines = customPrompt
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^(\d+[.)]|[-*•])\s+/.test(l))
    .map((l) => l.replace(/^(\d+[.)]|[-*•])\s+/, "").trim())
    .filter((l) => l.length >= 4);

  return lines.slice(0, 15).map((label, idx) => ({
    id: `T${idx + 1}`,
    label: label.slice(0, 160),
    variants: [],
  }));
}

/**
 * Maps a free-text platform string from the Judge prompt to a valid TargetPlatform.
 */
export function normalizeTargetPlatform(raw: string | undefined): TargetPlatform {
  const low = (raw || "").toLowerCase();
  if (low.includes("tiktok") || low.includes("tik tok")) return "tiktok";
  if (low.includes("reel") || low.includes("instagram") || low.includes("ig")) {
    return "instagram_reels";
  }
  return "youtube_shorts";
}

function tokenizeAlphaNum(raw: string): string[] {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2);
}

const CONCEPT_STOP_WORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "your", "about", "into",
  "have", "has", "had", "was", "were", "are", "is", "be", "been", "being",
  "not", "but", "what", "when", "where", "why", "how", "who", "you", "they",
  "them", "their", "our", "out", "can", "will", "would", "could", "should",
  "just", "more", "most", "very", "really", "also", "then", "than", "some",
  "any", "all", "one", "two", "its", "it's", "don't", "didn't", "won't",
  "make", "makes", "made", "need", "needs", "get", "gets", "got", "going",
  "thing", "things", "people", "way", "like", "think", "know", "mean",
  "actually", "first", "only", "much", "good", "bad", "great", "best",
]);

function contentTokens(raw: string): Set<string> {
  return new Set(
    tokenizeAlphaNum(raw).filter((w) => w.length >= 3 && !CONCEPT_STOP_WORDS.has(w)),
  );
}

function simpleStem(w: string): string {
  return w
    .replace(/(?:ing|tion|sion|ment|ness|ities|ity|ies|es|ed|s)$/i, "")
    .slice(0, 8);
}

function stemmedTokens(raw: string): Set<string> {
  const out = new Set<string>();
  for (const t of contentTokens(raw)) {
    const s = simpleStem(t);
    if (s.length >= 3) out.add(s);
  }
  return out;
}

export interface TeaserColdOpenDetection {
  teaserSentenceIds: Set<string>;
  teaserEndSec: number;
  matches: Array<{
    earlyId: string;
    earlySec: number;
    lateId: string;
    lateSec: number;
    overlap: number;
  }>;
}

/**
 * General cold-open / teaser detector (0 hard-coded phrases or timestamps).
 * Finds sentences near the start of the video whose phrasing reappears verbatim
 * or near-verbatim later in the body transcript, and marks that intro teaser
 * span so the pipeline clips from the full context later in the video instead.
 */
export function detectTeaserColdOpenSentenceIndices(
  sentences: SentenceUnit[],
  opts?: {
    openingWindowSec?: number;
    minLaterGapSec?: number;
    minLaterAbsSec?: number;
    ngramSize?: number;
  },
): TeaserColdOpenDetection {
  const teaserSentenceIds = new Set<string>();
  const matches: TeaserColdOpenDetection["matches"] = [];
  if (sentences.length < 4) {
    return { teaserSentenceIds, teaserEndSec: 0, matches };
  }

  const totalDur = sentences[sentences.length - 1]!.endSec;
  const openingWindowSec =
    opts?.openingWindowSec ?? Math.min(180, Math.max(75, totalDur * 0.12));
  const minLaterGapSec = opts?.minLaterGapSec ?? 45;
  const minLaterAbsSec = opts?.minLaterAbsSec ?? 90;
  const ngramSize = Math.max(6, opts?.ngramSize ?? 7);

  const earlyUnits = sentences.filter((s) => s.startSec <= openingWindowSec);
  const bodyUnits = sentences.filter((s) => s.startSec >= minLaterAbsSec);
  if (earlyUnits.length === 0 || bodyUnits.length === 0) {
    return { teaserSentenceIds, teaserEndSec: 0, matches };
  }

  // Build inverted index of n-grams across the body transcript
  const bodyNgramMap = new Map<string, SentenceUnit[]>();
  const bodyTokenSets = new Map<string, Set<string>>();
  for (const b of bodyUnits) {
    const toks = tokenizeAlphaNum(b.text);
    bodyTokenSets.set(b.id, contentTokens(b.text));
    for (let i = 0; i <= toks.length - ngramSize; i += 1) {
      const gram = toks.slice(i, i + ngramSize).join(" ");
      let arr = bodyNgramMap.get(gram);
      if (!arr) {
        arr = [];
        bodyNgramMap.set(gram, arr);
      }
      arr.push(b);
    }
  }

  let lastMatchedIdx = -1;
  const matchedIndices: number[] = [];

  for (const e of earlyUnits) {
    const toks = tokenizeAlphaNum(e.text);
    if (toks.length < ngramSize) continue;

    let bestMatch: { sent: SentenceUnit; overlap: number } | null = null;
    const hitCountById = new Map<string, { sent: SentenceUnit; hits: number }>();

    for (let i = 0; i <= toks.length - ngramSize; i += 1) {
      const gram = toks.slice(i, i + ngramSize).join(" ");
      const hits = bodyNgramMap.get(gram);
      if (!hits) continue;
      for (const h of hits) {
        if (h.startSec < Math.max(e.endSec + minLaterGapSec, minLaterAbsSec)) {
          continue;
        }
        const prev = hitCountById.get(h.id);
        if (prev) prev.hits += 1;
        else hitCountById.set(h.id, { sent: h, hits: 1 });
      }
    }

    for (const { sent, hits } of hitCountById.values()) {
      const eSet = contentTokens(e.text);
      const bSet = bodyTokenSets.get(sent.id) ?? new Set<string>();
      let shared = 0;
      for (const t of eSet) {
        if (bSet.has(t)) shared += 1;
      }
      const denom = Math.max(1, Math.min(eSet.size, bSet.size));
      const containment = shared / denom;
      if (hits >= 1 && ((hits >= 2 && shared >= 6) || (containment >= 0.72 && shared >= 6))) {
        if (!bestMatch || containment > bestMatch.overlap) {
          bestMatch = { sent, overlap: Number(containment.toFixed(2)) };
        }
      }
    }

    if (bestMatch) {
      matchedIndices.push(e.index);
      lastMatchedIdx = Math.max(lastMatchedIdx, e.index);
      matches.push({
        earlyId: e.id,
        earlySec: Number(e.startSec.toFixed(1)),
        lateId: bestMatch.sent.id,
        lateSec: Number(bestMatch.sent.startSec.toFixed(1)),
        overlap: bestMatch.overlap,
      });
    }
  }

  if (matchedIndices.length === 0) {
    return { teaserSentenceIds, teaserEndSec: 0, matches };
  }

  // Mark matched sentences and bridge short intro gaps inside the cold open
  // (e.g. a 10–20s host title card between two repeated teaser excerpts).
  for (const idx of matchedIndices) {
    teaserSentenceIds.add(sentences[idx]!.id);
  }
  const firstIdx = matchedIndices[0]!;
  if (lastMatchedIdx - firstIdx >= 1 && sentences[lastMatchedIdx]!.endSec <= openingWindowSec + 15) {
    for (let i = 0; i <= lastMatchedIdx; i += 1) {
      const s = sentences[i]!;
      // Only bridge the leading intro block when repeated teaser lines span across it
      if (i >= firstIdx && i <= lastMatchedIdx) {
        teaserSentenceIds.add(s.id);
      } else if (i < firstIdx && sentences[firstIdx]!.startSec <= 25) {
        teaserSentenceIds.add(s.id);
      }
    }
  }

  const teaserEndSec =
    lastMatchedIdx >= 0 ? sentences[lastMatchedIdx]!.endSec : 0;
  return { teaserSentenceIds, teaserEndSec, matches };
}

const AD_DISCLOSURE_RE =
  /\b(officially\s+partnered\s+with|proud\s+sponsor\s+of|sponsored\s+by|today'?s\s+sponsor|this\s+episode\s+is\s+brought\s+to\s+you\s+by|brought\s+to\s+you\s+by|quick\s+break\s+from\s+the\s+(?:conversation|show|episode)|take\s+a\s+quick\s+break|excited\s+to\s+share\s+with\s+you)\b/i;
const AD_PROMO_CODE_RE =
  /\b(promo\s+code|discount\s+code|coupon\s+code|use\s+(?:the\s+)?code|with\s+the\s+code|\d+%\s*off\b|percent\s+off|free\s+trial|try\s+\S+(?:\s+\S+)?\s+today\s+for\s+(?:just\s+)?\$\d+|for\s+your\s+first\s+(?:three|3|two|2|six|6)\s+months)\b/i;
const AD_CTA_URL_RE =
  /\b(dot\s*com\b|forward\s+slash\b|click\s+the\s+link\s+in\s+the\s+description|link\s+in\s+the\s+(?:description|show\s+notes)|head\s+to\s+\S+|visit\s+\S+\s*(?:dot\s*com|\.com)|claim\s+your\s+(?:trial|offer|discount))\b/i;
const AD_RETURN_TO_SHOW_RE =
  /\b(jump\s+back\s+(?:in|into|to)\s+the\s+(?:show|episode|conversation)|now\s+back\s+to\s+the\s+(?:show|episode|conversation)|back\s+to\s+our\s+conversation)\b/i;

/**
 * General sponsor-read / embedded ad-break detector (0 hard-coded brand names).
 * Flags a sentence window as an ad read ONLY when at least 2 distinct ad-cue
 * categories co-occur inside ~95 seconds, avoiding false positives on casual
 * mentions of websites or trials inside normal conversation.
 */
export function detectSponsorReadSentenceIds(
  sentences: SentenceUnit[],
): Set<string> {
  const flagged = new Set<string>();
  if (sentences.length === 0) return flagged;

  const hits = sentences.map((s) => ({
    disc: AD_DISCLOSURE_RE.test(s.text),
    promo: AD_PROMO_CODE_RE.test(s.text),
    cta: AD_CTA_URL_RE.test(s.text),
    ret: AD_RETURN_TO_SHOW_RE.test(s.text),
  }));

  const isCue = (i: number) =>
    hits[i]!.disc || hits[i]!.promo || hits[i]!.cta || hits[i]!.ret;

  for (let i = 0; i < sentences.length; i += 1) {
    if (!isCue(i)) continue;
    // Scan forward up to ~95s for companion ad cues
    let endIdx = i;
    let sawDisc = hits[i]!.disc;
    let sawPromo = hits[i]!.promo;
    let sawCta = hits[i]!.cta;
    let sawRet = hits[i]!.ret;

    for (let j = i + 1; j < sentences.length; j += 1) {
      if (sentences[j]!.startSec - sentences[i]!.startSec > 95) break;
      if (isCue(j)) {
        endIdx = j;
        sawDisc = sawDisc || hits[j]!.disc;
        sawPromo = sawPromo || hits[j]!.promo;
        sawCta = sawCta || hits[j]!.cta;
        sawRet = sawRet || hits[j]!.ret;
        if (hits[j]!.ret) break;
      }
    }

    const categories =
      (sawDisc ? 1 : 0) + (sawPromo ? 1 : 0) + (sawCta ? 1 : 0) + (sawRet ? 1 : 0);
    if (categories >= 2 && endIdx > i) {
      for (let k = i; k <= endIdx; k += 1) {
        flagged.add(sentences[k]!.id);
      }
      i = endIdx;
    }
  }

  return flagged;
}

const SELF_CORRECTION_RE =
  /\b(wait,?\s*no\b|sorry,?\s*(?:i\s+mean|not)\b|let\s+me\s+rephrase\b|what\s+i\s+meant\s+(?:to\s+say\s+)?(?:is|was)\b|actually,?\s+the\s+opposite\b|i\s+misspoke\b)/i;

const POSITIVE_CLAIM_WITH_NEGATIVE_REASON_RE =
  /\b((?:\w+\s+){0,2}is\s+(?:definitely\s+|really\s+|always\s+)?your\s+(?:best\s+)?friend\b[^.!?]{0,80}\b(?:eats?\s+cash|loses?\s+money|burns?\s+(?:cash|money)|hurts?|kills?|ruins?|destroys?)\b)/i;

/**
 * Deterministic detector for likely internal contradictions or speaker misspeaks.
 * NEVER edits or removes words automatically — returns advisory flags with a
 * suggested cut for editor review.
 */
export function detectInternalContradictionOrMisspeak(
  text: string,
): ClipReviewFlag[] {
  const flags: ClipReviewFlag[] = [];
  const clean = text.trim();
  if (!clean) return flags;

  const polarityMatch = POSITIVE_CLAIM_WITH_NEGATIVE_REASON_RE.exec(clean);
  if (polarityMatch?.[1]) {
    flags.push({
      kind: "possible_misspeak",
      excerpt: polarityMatch[1].trim().slice(0, 180),
      reason:
        "Positive phrase appears right before a negative reason — the speaker may have misspoken or dropped a negation.",
      suggested_cut:
        "Review and consider cutting the clause or clarifying with a caption note (do not remove automatically).",
    });
  }

  const selfCorrMatch = SELF_CORRECTION_RE.exec(clean);
  if (selfCorrMatch) {
    const start = Math.max(0, selfCorrMatch.index - 45);
    const end = Math.min(clean.length, selfCorrMatch.index + 95);
    flags.push({
      kind: "self_correction",
      excerpt: clean.slice(start, end).trim(),
      reason: "Speaker pauses to rephrase or correct an earlier statement.",
      suggested_cut:
        "Consider trimming the mistaken lead-up clause so viewers hear only the corrected statement.",
    });
  }

  return flags;
}

/**
 * Guard against harmful repairs: returns true only when the repaired candidate
 * keeps or improves quality relative to the original candidate.
 */
export function didRepairImproveOrHoldClip(
  original: Pick<
    JudgedCandidate,
    "verdict" | "editorialScore" | "standalone" | "payoff" | "singleIdea"
  >,
  repaired: Pick<
    JudgedCandidate,
    "verdict" | "editorialScore" | "standalone" | "payoff" | "singleIdea"
  >,
): boolean {
  if (repaired.singleIdea === false) return false;
  if (original.verdict === "keep" && repaired.verdict !== "keep") return false;
  if (original.verdict === "fix" && repaired.verdict === "reject") return false;

  const origScore = original.editorialScore;
  const repScore = repaired.editorialScore;
  if (origScore !== null && repScore !== null && repScore < origScore) {
    return false;
  }
  if (
    origScore !== null &&
    repScore !== null &&
    repScore === origScore &&
    original.standalone !== null &&
    repaired.standalone !== null &&
    repaired.standalone < original.standalone
  ) {
    return false;
  }
  return true;
}

/**
 * Eliminates clips that make the SAME core point (conceptual duplicates even
 * when timestamps do not overlap — e.g. two separate takes on the same claim).
 * Prefers higher editorialScore, then clean single over remix, then higher payoff.
 */
export function suppressSamePointDuplicates<
  T extends {
    id: string;
    title: string;
    thesis?: string;
    text: string;
    startSec: number;
    endSec: number;
    editorialScore: number | null;
    payoff?: number | null;
    standalone?: number | null;
  },
>(
  candidates: T[],
  opts?: {
    thesisJaccardThreshold?: number;
    titleConceptJaccardThreshold?: number;
  },
): {
  kept: T[];
  rejected: RejectedCandidateRecord[];
} {
  const thesisThreshold = opts?.thesisJaccardThreshold ?? 0.45;
  const titleThreshold = opts?.titleConceptJaccardThreshold ?? 0.55;

  const ranked = [...candidates].sort((a, b) => {
    const scoreDiff = (b.editorialScore ?? -1) - (a.editorialScore ?? -1);
    if (scoreDiff !== 0) return scoreDiff;
    const payDiff = (b.payoff ?? -1) - (a.payoff ?? -1);
    if (payDiff !== 0) return payDiff;
    return (b.standalone ?? -1) - (a.standalone ?? -1);
  });

  const kept: T[] = [];
  const keptMeta: Array<{
    item: T;
    thesisStems: Set<string>;
    titleStems: Set<string>;
  }> = [];
  const rejected: RejectedCandidateRecord[] = [];

  const jaccard = (a: Set<string>, b: Set<string>): { score: number; shared: number } => {
    if (a.size === 0 || b.size === 0) return { score: 0, shared: 0 };
    let shared = 0;
    for (const x of a) {
      if (b.has(x)) shared += 1;
    }
    const union = a.size + b.size - shared;
    return { score: union > 0 ? shared / union : 0, shared };
  };

  for (const cand of ranked) {
    const candThesis = stemmedTokens(cand.thesis || "");
    const candTitle = stemmedTokens(cand.title || "");

    let dupOf: T | null = null;
    for (const k of keptMeta) {
      if (candThesis.size >= 3 && k.thesisStems.size >= 3) {
        const j = jaccard(candThesis, k.thesisStems);
        if (j.score >= thesisThreshold || (j.shared >= 3 && j.shared / Math.min(candThesis.size, k.thesisStems.size) >= 0.65)) {
          dupOf = k.item;
          break;
        }
      }
      if (candTitle.size >= 2 && k.titleStems.size >= 2) {
        const jt = jaccard(candTitle, k.titleStems);
        if (jt.score >= titleThreshold && jt.shared >= 2) {
          dupOf = k.item;
          break;
        }
      }
    }

    if (dupOf) {
      rejected.push({
        stage: "same_point_duplicate",
        kind: "single",
        id: cand.id,
        title: cand.title,
        startSec: cand.startSec,
        endSec: cand.endSec,
        durationSec: Number(Math.max(0, cand.endSec - cand.startSec).toFixed(1)),
        reason: `Makes the same core point as higher-scoring clip "${dupOf.title}" (${fmtSecSimple(dupOf.startSec)}-${fmtSecSimple(dupOf.endSec)}).`,
      });
      continue;
    }

    kept.push(cand);
    keptMeta.push({ item: cand, thesisStems: candThesis, titleStems: candTitle });
  }

  return { kept, rejected };
}

function fmtSecSimple(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

import Groq from "groq-sdk";
import { z } from "zod";
import {
  type AnalyzeJobPayload,
  buildProjectEditTimeline,
  type ClipEditData,
  type ClipSegment,
  type ClipViralityScore,
  computePlatformFit,
  computePaddedTimesFromIndices,
  expandToCompleteSentenceBounds,
  getSegmentsTotalDuration,
  type LayoutMode,
  type LlmAnalysisResult,
  llmAnalysisResultSchema,
  type LlmRemixResult,
  llmRemixResultSchema,
  locatePhraseInWords,
  normalizeClipEditData,
  type ProjectLens,
  refineClipBoundaries,
  scoreBoundaryCandidate,
  type WordToken,
} from "@clipstack/shared";
import { checkAndChargeProjectAnalysisCredits } from "../credits.js";
import { ensureWorkerSchema, pool } from "../db.js";
import {
  createProgressReporter,
  markProjectFailed,
  markProjectReady,
} from "../progress.js";

const HANGING_STARTER_WORDS = new Set([
  "you've",
  "i've",
  "we've",
  "they've",
  "and",
  "or",
  "but",
  "the",
  "a",
  "an",
  "to",
  "of",
  "in",
  "that",
  "is",
  "are",
  "for",
  "with",
]);

const FILLER_PREFIX_WORDS = new Set([
  "now",
  "and",
  "so",
  "okay",
  "ok",
  "well",
  "next",
  "then",
  "also",
]);

const INTRO_TWO_WORD_PREFIXES = new Set(["here is", "this is", "that is"]);
const INTRO_ONE_WORD_PREFIXES = new Set([
  "here's",
  "heres",
  "this's",
  "that's",
  "thats",
]);

const ORDINAL_WORDS = new Set([
  "first",
  "second",
  "third",
  "fourth",
  "fifth",
  "sixth",
  "seventh",
  "eighth",
  "ninth",
  "tenth",
  "1st",
  "2nd",
  "3rd",
  "4th",
  "5th",
  "6th",
  "7th",
  "8th",
  "9th",
  "10th",
]);

const CARDINAL_WORDS = new Set([
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
]);

const LIST_NOUN_WORDS = new Set([
  "point",
  "step",
  "thing",
  "one",
  "rule",
  "way",
  "tip",
  "lesson",
  "key",
  "secret",
  "item",
  "principle",
]);

const STANDALONE_LIST_OPENERS = new Set([
  "first",
  "second",
  "third",
  "fourth",
  "fifth",
  "sixth",
  "seventh",
  "eighth",
  "ninth",
  "tenth",
  "firstly",
  "secondly",
  "thirdly",
  "fourthly",
  "fifthly",
  "lastly",
  "finally",
  "one",
  "two",
  "three",
  "four",
  "five",
]);

const DANGLING_STARTER_AFTER_PERIOD = new Set([
  "one",
  "two",
  "three",
  "four",
  "five",
  "now",
  "and",
  "so",
  "but",
  "the",
  "this",
  "that",
  "you",
  "i",
  "we",
  "he",
  "she",
  "they",
  "it",
  "you've",
  "i've",
]);

const DANGLING_TRAILING_WORDS = new Set([
  "you've",
  "i've",
  "we've",
  "they've",
  "don't",
  "doesn't",
  "won't",
  "can't",
  "isn't",
  "aren't",
  "and",
  "or",
  "but",
  "the",
  "a",
  "an",
  "to",
  "of",
  "in",
  "for",
  "with",
  "that",
  "which",
  "who",
  "if",
  "when",
  "because",
  "so",
  "as",
]);

export function normalizeToken(w: string): string {
  return w
    .replace(/^[^a-zA-Z0-9']+|[^a-zA-Z0-9']+$/g, "")
    .toLowerCase();
}

function isCardinalOrOrdinalOrDigit(norm: string): boolean {
  return ORDINAL_WORDS.has(norm) || CARDINAL_WORDS.has(norm) || /^\d+$/.test(norm);
}

function skipOptionalConnectingIsPhrase(
  words: WordToken[],
  idx: number,
  maxIdx: number,
): number {
  if (idx > maxIdx) return idx;
  const norm = normalizeToken(words[idx]!.w);
  if (norm === "is" || norm === "was" || norm === "are") {
    let next = idx + 1;
    if (next <= maxIdx) {
      const follow = normalizeToken(words[next]!.w);
      if (follow === "this" || follow === "to") {
        next += 1;
      }
    }
    return next;
  }
  return idx;
}

export function stripLeadingListNumber(
  words: WordToken[],
  startIdx: number,
  endIdx: number,
): number {
  let cursor = startIdx;

  for (let pass = 0; pass < 2; pass++) {
    let idx = cursor;
    const windowLimit = Math.min(endIdx - 1, idx + 8);
    if (idx > windowLimit) break;

    let candidateIdx = idx;

    // Also skip 1-2 trailing words from a previous sentence separated by a >= 0.6s pause before a list-number opener
    if (cursor === startIdx && pass === 0) {
      for (let skip = 1; skip <= 2 && idx + skip <= windowLimit; skip++) {
        const gap = words[idx + skip]!.s - words[idx + skip - 1]!.e;
        if (gap >= 0.6) {
          candidateIdx = idx + skip;
          break;
        }
      }
    }

    // Optional filler prefix tokens
    while (
      candidateIdx <= windowLimit &&
      FILLER_PREFIX_WORDS.has(normalizeToken(words[candidateIdx]!.w))
    ) {
      candidateIdx += 1;
    }

    // Optional intro prefix tokens ("here's", "here is", "this is", "that's")
    if (candidateIdx <= windowLimit) {
      const w0 = normalizeToken(words[candidateIdx]!.w);
      if (INTRO_ONE_WORD_PREFIXES.has(w0)) {
        candidateIdx += 1;
      } else if (candidateIdx + 1 <= windowLimit) {
        const pair = `${w0} ${normalizeToken(words[candidateIdx + 1]!.w)}`;
        if (INTRO_TWO_WORD_PREFIXES.has(pair)) {
          candidateIdx += 2;
        }
      }
    }

    if (candidateIdx > windowLimit) break;

    const t0 = normalizeToken(words[candidateIdx]!.w);
    let matchedEnd: number | null = null;

    // Pattern 1 & 2: "the <ordinal> (point|step|thing|one|...) (is|is this|is to)?"
    if (t0 === "the" && candidateIdx + 2 <= windowLimit) {
      const t1 = normalizeToken(words[candidateIdx + 1]!.w);
      const t2 = normalizeToken(words[candidateIdx + 2]!.w);
      if (ORDINAL_WORDS.has(t1) && LIST_NOUN_WORDS.has(t2)) {
        matchedEnd = skipOptionalConnectingIsPhrase(
          words,
          candidateIdx + 3,
          windowLimit,
        );
      }
    }

    // Pattern 3: "(number|step|point|...) (<cardinal>|<ordinal>|\d+) (is|is this|is to)?"
    if (
      matchedEnd === null &&
      (t0 === "number" || LIST_NOUN_WORDS.has(t0)) &&
      t0 !== "one" &&
      candidateIdx + 1 <= windowLimit
    ) {
      const t1 = normalizeToken(words[candidateIdx + 1]!.w);
      if (isCardinalOrOrdinalOrDigit(t1)) {
        matchedEnd = skipOptionalConnectingIsPhrase(
          words,
          candidateIdx + 2,
          windowLimit,
        );
      }
    }

    // Pattern 4: Standalone ordinal/number opener followed by punctuation or "is" / "of all"
    if (matchedEnd === null && STANDALONE_LIST_OPENERS.has(t0)) {
      const raw0 = words[candidateIdx]!.w.trim();
      const hasTrailPunct = /[,.:;\-]$/.test(raw0);
      const nextNorm =
        candidateIdx + 1 <= windowLimit
          ? normalizeToken(words[candidateIdx + 1]!.w)
          : "";
      const next2Norm =
        candidateIdx + 2 <= windowLimit
          ? normalizeToken(words[candidateIdx + 2]!.w)
          : "";

      if (nextNorm === "of" && next2Norm === "all") {
        matchedEnd = candidateIdx + 3;
      } else if (nextNorm === "is") {
        matchedEnd = skipOptionalConnectingIsPhrase(
          words,
          candidateIdx + 1,
          windowLimit,
        );
      } else if (hasTrailPunct) {
        matchedEnd = candidateIdx + 1;
      }
    }

    if (matchedEnd === null || matchedEnd <= cursor) {
      break;
    }

    // Safety guard: keep at least 2 words and >= 0.8s remaining
    if (
      endIdx - matchedEnd >= 1 &&
      matchedEnd <= endIdx &&
      words[endIdx]!.e - words[matchedEnd]!.s >= 0.8
    ) {
      cursor = matchedEnd;
    } else {
      break;
    }
  }

  return cursor;
}

export function trimDanglingTrailingWords(
  words: WordToken[],
  startIdx: number,
  endIdx: number,
): number {
  let cursor = endIdx;
  if (cursor <= startIdx + 2) return cursor;

  const canTrimTo = (nextEnd: number): boolean =>
    nextEnd > startIdx + 1 &&
    words[nextEnd]!.e - words[startIdx]!.s >= 1.0;

  // Case A: "...very basic things. One"
  if (
    cursor - 1 >= startIdx + 1 &&
    /[.!?]$/.test(words[cursor - 1]!.w) &&
    !/[.!?]$/.test(words[cursor]!.w) &&
    canTrimTo(cursor - 1)
  ) {
    cursor -= 1;
  }

  // Case B: "...sentence end. One more" -> step back past sentence boundary if short starter leaked
  if (
    cursor - 2 >= startIdx + 1 &&
    /[.!?]$/.test(words[cursor - 2]!.w) &&
    !/[.!?]$/.test(words[cursor]!.w) &&
    DANGLING_STARTER_AFTER_PERIOD.has(normalizeToken(words[cursor - 1]!.w)) &&
    canTrimTo(cursor - 2)
  ) {
    cursor -= 2;
  }

  // Case C: Up to 2 iterations for clear dangling trailing words
  for (let i = 0; i < 2; i++) {
    if (cursor <= startIdx + 2) break;
    const rawLast = words[cursor]!.w.trim();
    if (/[.!?]$/.test(rawLast)) break;
    const normLast = normalizeToken(rawLast);
    if (DANGLING_TRAILING_WORDS.has(normLast) && canTrimTo(cursor - 1)) {
      cursor -= 1;
    } else {
      break;
    }
  }

  return cursor;
}

export function groupWordsIntoTimestampedSentences(words: WordToken[]): string {
  const sentences: string[] = [];
  let current: WordToken[] = [];

  for (let i = 0; i < words.length; i++) {
    const token = words[i]!;
    const nextToken = words[i + 1];
    current.push(token);

    const endsSentence = /[.!?]$/.test(token.w);
    const pauseGap = nextToken ? nextToken.s - token.e : 0;
    const hasMajorPause = pauseGap >= 0.7;
    const hasPause = pauseGap >= 0.5;
    const hasClausePunct = /[,;:]$/.test(token.w);
    const isHangingStarter = HANGING_STARTER_WORDS.has(normalizeToken(token.w));

    const shouldBreak =
      (endsSentence && (current.length >= 10 || pauseGap >= 0.5)) ||
      hasMajorPause ||
      (hasPause && current.length >= 12) ||
      (hasClausePunct && current.length >= 40) ||
      (current.length >= 44 && !isHangingStarter) ||
      current.length >= 50;

    if (shouldBreak && current.length > 0) {
      const first = current[0]!;
      const last = current[current.length - 1]!;
      sentences.push(
        `[${first.s.toFixed(1)}-${last.e.toFixed(1)}] ${current.map((w) => w.w).join(" ")}`,
      );
      current = [];
    }
  }
  if (current.length > 0) {
    const first = current[0]!;
    const last = current[current.length - 1]!;
    sentences.push(
      `[${first.s.toFixed(1)}-${last.e.toFixed(1)}] ${current.map((w) => w.w).join(" ")}`,
    );
  }
  return sentences.join("\n");
}

export function splitTranscriptIntoChunks(
  words: WordToken[],
  maxCharsPerChunk = 11500,
): string[] {
  const formatted = groupWordsIntoTimestampedSentences(words);
  if (!formatted) return [];
  if (formatted.length <= maxCharsPerChunk) {
    return [formatted];
  }

  const lines = formatted.split("\n");
  const chunks: string[] = [];
  let currentLines: string[] = [];
  let currentLen = 0;

  for (const line of lines) {
    const addLen = line.length + (currentLines.length > 0 ? 1 : 0);
    if (currentLines.length > 0 && currentLen + addLen > maxCharsPerChunk) {
      chunks.push(currentLines.join("\n"));
      currentLines = [line];
      currentLen = line.length;
    } else {
      currentLines.push(line);
      currentLen += addLen;
    }
  }

  if (currentLines.length > 0) {
    chunks.push(currentLines.join("\n"));
  }

  return chunks;
}

export function extractJsonObject(raw: string): unknown {
  const cleaned = raw
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  const slice =
    firstBrace !== -1 && lastBrace > firstBrace
      ? cleaned.slice(firstBrace, lastBrace + 1)
      : cleaned;
  return JSON.parse(slice) as unknown;
}

function parseGroqRetryWaitMs(err: unknown): number {
  const msg = err instanceof Error ? err.message : String(err);
  const match = /try again in\s+(\d+(?:\.\d+)?)\s*(ms|s|m)/i.exec(msg);
  if (match) {
    const val = Number.parseFloat(match[1]!);
    const unit = match[2]!.toLowerCase();
    const baseMs =
      unit === "ms" ? val : unit === "m" ? val * 60_000 : val * 1000;
    return Math.min(75_000, Math.max(2000, Math.round(baseMs + 1500)));
  }

  const anyErr = err as { headers?: Record<string, string> | { get?: (k: string) => string | null } };
  const retryAfterRaw =
    typeof anyErr?.headers?.get === "function"
      ? anyErr.headers.get("retry-after")
      : (anyErr?.headers as Record<string, string> | undefined)?.["retry-after"];
  if (retryAfterRaw) {
    const secs = Number.parseFloat(retryAfterRaw);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(75_000, Math.max(2000, Math.round(secs * 1000 + 1500)));
    }
  }

  return 20_000;
}

function getHttpStatus(err: unknown): number | undefined {
  const anyErr = err as { status?: number; statusCode?: number };
  if (typeof anyErr?.status === "number") return anyErr.status;
  if (typeof anyErr?.statusCode === "number") return anyErr.statusCode;
  return undefined;
}

export async function createGroqCompletionWithRetry(
  groq: Groq,
  params: {
    model: string;
    temperature: number;
    systemPrompt: string;
    userPrompt: string;
    useJsonMode?: boolean;
    maxRetries?: number;
  },
): Promise<string> {
  const {
    model,
    temperature,
    systemPrompt,
    userPrompt,
    useJsonMode = true,
    maxRetries = 5,
  } = params;

  let jsonMode = useJsonMode;
  let transientAttempts = 0;

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const completion = await groq.chat.completions.create({
        model,
        temperature,
        ...(jsonMode ? { response_format: { type: "json_object" as const } } : {}),
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      });
      const content = completion.choices[0]?.message?.content;
      if (!content) {
        throw new Error("Groq LLM returned an empty response");
      }
      return content;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = getHttpStatus(err);

      if (msg.includes("json_validate_failed") && jsonMode) {
        jsonMode = false;
        continue;
      }

      if (status === 413 || msg.includes("Request too large")) {
        throw err;
      }

      const isRateLimit =
        status === 429 ||
        msg.includes("try again in") ||
        (msg.includes("rate_limit_exceeded") && status !== 413);

      if (isRateLimit && attempt <= maxRetries) {
        const waitMs = parseGroqRetryWaitMs(err);
        console.log(
          `[worker:groq] Rate limit hit, waiting ${(waitMs / 1000).toFixed(1)}s before retry (attempt ${attempt}/${maxRetries})...`,
        );
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }

      const isTransient =
        (status !== undefined && status >= 500) ||
        /ECONNRESET|ETIMEDOUT|fetch failed|network|timed out|timeout|aborted/i.test(
          msg,
        );

      if (isTransient && transientAttempts < 2) {
        transientAttempts += 1;
        await new Promise((resolve) =>
          setTimeout(resolve, 3000 * transientAttempts),
        );
        continue;
      }

      throw err;
    }
  }

  throw new Error("Groq LLM request failed after maximum retries");
}

function findBestWordRange(
  words: WordToken[],
  rawStart: number,
  rawEnd: number,
): { startIdx: number; endIdx: number } {
  let bestStartIdx = 0;
  let minStartDiff = Number.POSITIVE_INFINITY;
  for (let i = 0; i < words.length; i++) {
    const diff = Math.abs(words[i]!.s - rawStart);
    if (diff < minStartDiff) {
      minStartDiff = diff;
      bestStartIdx = i;
    }
  }

  let bestEndIdx = words.length - 1;
  let minEndDiff = Number.POSITIVE_INFINITY;
  for (let i = bestStartIdx; i < words.length; i++) {
    const diff = Math.abs(words[i]!.e - rawEnd);
    if (diff < minEndDiff) {
      minEndDiff = diff;
      bestEndIdx = i;
    }
  }

  if (bestEndIdx < bestStartIdx) {
    bestEndIdx = bestStartIdx;
  }

  return { startIdx: bestStartIdx, endIdx: bestEndIdx };
}

export interface SnapSegmentInput extends ClipSegment {
  start_phrase?: string;
  end_phrase?: string;
}

export function snapToWordIndices(
  words: WordToken[],
  rawStart: number,
  rawEnd: number,
  options?: {
    stripListNumbers?: boolean;
    searchRadiusWords?: number;
    startPhrase?: string;
    endPhrase?: string;
  },
): { startIdx: number; endIdx: number } {
  if (words.length === 0) {
    return { startIdx: 0, endIdx: 0 };
  }

  let { startIdx, endIdx } = findBestWordRange(words, rawStart, rawEnd);

  const matchedStart = locatePhraseInWords(
    words,
    options?.startPhrase,
    rawStart,
    "start",
    35,
  );
  const matchedEnd = locatePhraseInWords(
    words,
    options?.endPhrase,
    rawEnd,
    "end",
    35,
  );

  if (matchedStart !== null) {
    startIdx = matchedStart;
  }
  if (matchedEnd !== null && matchedEnd >= startIdx) {
    endIdx = matchedEnd;
  }

  if (options?.stripListNumbers) {
    startIdx = stripLeadingListNumber(words, startIdx, endIdx);
  }
  endIdx = trimDanglingTrailingWords(words, startIdx, endIdx);

  // When both start_phrase and end_phrase matched verbatim in words[], preserve the
  // anchor window if clean; otherwise allow a small ±4-word snap to a nearby boundary.
  const bothPhrasesMatched =
    matchedStart !== null && matchedEnd !== null && matchedEnd >= matchedStart;
  const phraseCheck = bothPhrasesMatched
    ? scoreBoundaryCandidate(words, startIdx, endIdx)
    : null;
  const refined = refineClipBoundaries(words, startIdx, endIdx, {
    searchRadiusWords: bothPhrasesMatched
      ? phraseCheck && phraseCheck.penalties.length > 0
        ? 4
        : 0
      : (options?.searchRadiusWords ?? 12),
    minDurationSec: 1.5,
  });

  const expanded = expandToCompleteSentenceBounds(
    words,
    refined.startIdx,
    refined.endIdx,
    { maxBackWords: 26, maxForwardWords: 45 },
  );

  return {
    startIdx: expanded.startIdx,
    endIdx: trimDanglingTrailingWords(words, expanded.startIdx, expanded.endIdx),
  };
}

export function snapToWordBoundaries(
  words: WordToken[],
  rawStart: number,
  rawEnd: number,
  options?: {
    stripListNumbers?: boolean;
    searchRadiusWords?: number;
    startPhrase?: string;
    endPhrase?: string;
    leadPadSec?: number;
    tailPadSec?: number;
  },
): { startSec: number; endSec: number } {
  if (words.length === 0) {
    return {
      startSec: Math.max(0, Number(rawStart.toFixed(3))),
      endSec: Math.max(rawStart + 1, Number(rawEnd.toFixed(3))),
    };
  }

  const { startIdx, endIdx } = snapToWordIndices(
    words,
    rawStart,
    rawEnd,
    options,
  );
  const times = computePaddedTimesFromIndices(words, startIdx, endIdx, {
    leadPadSec: options?.leadPadSec ?? 0.05,
    tailPadSec: options?.tailPadSec ?? 0.28,
  });

  return {
    startSec: times.startSec,
    endSec: times.endSec,
  };
}

export function buildSnappedMomentExcerpt(
  words: WordToken[],
  rawStart: number,
  rawEnd: number,
  options?: { startPhrase?: string; endPhrase?: string; stripListNumbers?: boolean },
): { startSec: number; endSec: number; excerpt: string } {
  if (words.length === 0) {
    return { startSec: rawStart, endSec: rawEnd, excerpt: "" };
  }
  const { startIdx, endIdx } = snapToWordIndices(words, rawStart, rawEnd, {
    stripListNumbers: options?.stripListNumbers ?? true,
    startPhrase: options?.startPhrase,
    endPhrase: options?.endPhrase,
  });
  const times = computePaddedTimesFromIndices(words, startIdx, endIdx, {
    leadPadSec: 0.04,
    tailPadSec: 0.06,
  });
  const spoken = words
    .slice(startIdx, endIdx + 1)
    .map((w) => w.w)
    .join(" ")
    .trim();
  const excerpt =
    spoken.length <= 420
      ? spoken
      : `${spoken.slice(0, 200).trim()} ... ${spoken.slice(-200).trim()}`;
  return {
    startSec: times.startSec,
    endSec: times.endSec,
    excerpt,
  };
}

export function snapSegmentsToWordBoundaries(
  words: WordToken[],
  rawSegments?: SnapSegmentInput[] | null,
  fallbackStart?: number,
  fallbackEnd?: number,
  options?: {
    stripListNumbers?: boolean;
    startPhrase?: string;
    endPhrase?: string;
  },
): ClipSegment[] {
  const candidates: SnapSegmentInput[] =
    Array.isArray(rawSegments) && rawSegments.length > 0
      ? rawSegments
      : fallbackStart !== undefined && fallbackEnd !== undefined
        ? [
            {
              start_sec: fallbackStart,
              end_sec: fallbackEnd,
              start_phrase: options?.startPhrase,
              end_phrase: options?.endPhrase,
            },
          ]
        : [];

  if (words.length === 0) {
    return candidates
      .filter(
        (s) =>
          Number.isFinite(s.start_sec) &&
          Number.isFinite(s.end_sec) &&
          s.end_sec > s.start_sec,
      )
      .map((s) => ({
        start_sec: Math.max(0, Number(s.start_sec.toFixed(3))),
        end_sec: Math.max(s.start_sec + 1, Number(s.end_sec.toFixed(3))),
      }));
  }

  const snappedEntries: Array<{
    startIdx: number;
    endIdx: number;
    startSec: number;
    endSec: number;
  }> = [];

  for (const seg of candidates) {
    if (
      !Number.isFinite(seg.start_sec) ||
      !Number.isFinite(seg.end_sec) ||
      seg.end_sec <= seg.start_sec
    ) {
      continue;
    }
    const { startIdx, endIdx } = snapToWordIndices(
      words,
      seg.start_sec,
      seg.end_sec,
      {
        stripListNumbers: options?.stripListNumbers,
        startPhrase: seg.start_phrase ?? options?.startPhrase,
        endPhrase: seg.end_phrase ?? options?.endPhrase,
      },
    );
    const baseTimes = computePaddedTimesFromIndices(words, startIdx, endIdx, {
      leadPadSec: 0.04,
      tailPadSec: 0.08,
    });
    const startSec = baseTimes.startSec;
    const endSec = baseTimes.endSec;
    if (endSec <= startSec) continue;

    // Skip if any already-accepted segment completely contains this range
    const containedInExisting = snappedEntries.some(
      (existing) =>
        startSec >= existing.startSec - 0.3 &&
        endSec <= existing.endSec + 0.3,
    );
    if (containedInExisting) {
      continue;
    }

    // Merge if overlapping or nearly touching any existing segment
    const overlapIdx = snappedEntries.findIndex(
      (existing) =>
        startSec <= existing.endSec + 0.35 &&
        endSec >= existing.startSec - 0.35,
    );
    if (overlapIdx !== -1) {
      const existing = snappedEntries[overlapIdx]!;
      existing.startIdx = Math.min(existing.startIdx, startIdx);
      existing.endIdx = Math.max(existing.endIdx, endIdx);
      const mergedTimes = computePaddedTimesFromIndices(
        words,
        existing.startIdx,
        existing.endIdx,
        { leadPadSec: 0.04, tailPadSec: 0.08 },
      );
      existing.startSec = mergedTimes.startSec;
      existing.endSec = mergedTimes.endSec;
      continue;
    }

    snappedEntries.push({ startIdx, endIdx, startSec, endSec });
  }

  if (snappedEntries.length === 0) {
    const first = words[0]!;
    const last = words[Math.min(words.length - 1, 60)]!;
    return [
      { start_sec: first.s, end_sec: Math.max(first.s + 0.5, last.e) },
    ];
  }

  // Give internal remix cuts enough lead/tail room so final consonants and syllables
  // never clip abruptly (clamped before adjacent spoken words), and give the final
  // cut of the clip natural vocal decay (~320ms) so the ending settles cleanly.
  const total = snappedEntries.length;
  return snappedEntries.map((entry, idx) => {
    const isFirst = idx === 0;
    const isLast = idx === total - 1;
    const times = computePaddedTimesFromIndices(
      words,
      entry.startIdx,
      entry.endIdx,
      {
        leadPadSec: isFirst ? 0.05 : 0.045,
        tailPadSec: isLast ? 0.32 : 0.11,
      },
    );
    return {
      start_sec: times.startSec,
      end_sec: times.endSec,
    };
  });
}

function describeLens(lens: ProjectLens, customPrompt: string | null): string {
  switch (lens) {
    case "best_hook":
      return "Focus on the sharpest opening hooks, curiosity gaps, and high-retention story beats.";
    case "contrarian_take":
      return "Focus on bold, counter-intuitive perspectives, myth-busting insights, and strong creator opinions.";
    case "custom_prompt":
      return customPrompt?.trim()
        ? `Follow this custom creator lens closely: ${customPrompt.trim()}\nIMPORTANT: The transcript comes from automatic speech-to-text, so names, places, and rare words may be spelled differently or phonetically (e.g. "Stephen" vs "Steven", "circling" vs "circumambulation"). Match requested topics by meaning and sound even when spelling differs.`
        : "Find the most compelling self-contained segments for solo creator social distribution.";
    case "actionable_tip":
    default:
      return "Focus on concrete, step-by-step advice, frameworks, and practical takeaways viewers can immediately apply.";
  }
}

type CandidateClipItem = {
  title: string;
  hook_reason: string;
  start_sec: number;
  end_sec: number;
  start_phrase?: string;
  end_phrase?: string;
  segments?: LlmAnalysisResult["clips"][number]["segments"];
  score?: LlmAnalysisResult["clips"][number]["score"];
  platform_fit?: LlmAnalysisResult["clips"][number]["platform_fit"];
};

type RemixMomentItem = {
  label: string;
  quote_summary: string;
  start_sec: number;
  end_sec: number;
  start_phrase?: string;
  end_phrase?: string;
  excerpt?: string;
};

function asFiniteNumber(val: unknown): number | null {
  const n = typeof val === "number" ? val : typeof val === "string" ? Number(val) : NaN;
  return Number.isFinite(n) ? n : null;
}

function sanitizeCandidateClips(
  raw: unknown,
  durationSec: number,
): CandidateClipItem[] {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  const list = Array.isArray(raw) ? raw : Array.isArray(obj?.clips) ? obj.clips : [];
  const maxDur = durationSec > 0 ? durationSec : Number.POSITIVE_INFINITY;
  const cleaned: CandidateClipItem[] = [];

  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const startRaw = asFiniteNumber(item.start_sec);
    const endRaw = asFiniteNumber(item.end_sec);
    if (startRaw === null || endRaw === null) continue;

    const start_sec = Math.max(0, startRaw);
    const end_sec = Math.min(maxDur, endRaw);
    if (end_sec <= start_sec + 3) continue;

    const rawTitle = typeof item.title === "string" ? item.title.trim() : "";
    const rawReason = typeof item.hook_reason === "string" ? item.hook_reason.trim() : "";
    const title = (rawTitle || "Highlight clip").slice(0, 180);
    const hook_reason = (rawReason || "Selected self-contained highlight moment.").slice(0, 500);

    const out: CandidateClipItem = { title, hook_reason, start_sec, end_sec };
    if (typeof item.start_phrase === "string" && item.start_phrase.trim()) {
      out.start_phrase = item.start_phrase.trim().slice(0, 200);
    }
    if (typeof item.end_phrase === "string" && item.end_phrase.trim()) {
      out.end_phrase = item.end_phrase.trim().slice(0, 200);
    }
    if (Array.isArray(item.segments)) {
      const segCheck = llmAnalysisResultSchema.shape.clips.element.shape.segments.safeParse(
        item.segments,
      );
      if (segCheck.success && segCheck.data && segCheck.data.length > 0) {
        out.segments = segCheck.data;
      }
    }
    if (item.score) {
      const scoreCheck = llmAnalysisResultSchema.shape.clips.element.shape.score.safeParse(
        item.score,
      );
      if (scoreCheck.success) out.score = scoreCheck.data;
    }
    if (item.platform_fit) {
      const fitCheck = llmAnalysisResultSchema.shape.clips.element.shape.platform_fit.safeParse(
        item.platform_fit,
      );
      if (fitCheck.success) out.platform_fit = fitCheck.data;
    }
    cleaned.push(out);
  }
  return cleaned;
}

function sanitizeRemixMoments(
  raw: unknown,
  durationSec: number,
): RemixMomentItem[] {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  const list = Array.isArray(obj?.remix_moments) ? obj.remix_moments : [];
  const maxDur = durationSec > 0 ? durationSec : Number.POSITIVE_INFINITY;
  const cleaned: RemixMomentItem[] = [];

  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const startRaw = asFiniteNumber(item.start_sec);
    const endRaw = asFiniteNumber(item.end_sec);
    if (startRaw === null || endRaw === null) continue;

    const start_sec = Math.max(0, startRaw);
    const end_sec = Math.min(maxDur, endRaw);
    if (end_sec - start_sec < 6.0) continue;

    const label = (typeof item.label === "string" ? item.label.trim() : "") || "Key moment";
    const quote_summary =
      (typeof item.quote_summary === "string" ? item.quote_summary.trim() : "") ||
      "Key point from the recording.";

    const out: RemixMomentItem = {
      label: label.slice(0, 120),
      quote_summary: quote_summary.slice(0, 320),
      start_sec,
      end_sec,
    };
    if (typeof item.start_phrase === "string" && item.start_phrase.trim()) {
      out.start_phrase = item.start_phrase.trim().slice(0, 200);
    }
    if (typeof item.end_phrase === "string" && item.end_phrase.trim()) {
      out.end_phrase = item.end_phrase.trim().slice(0, 200);
    }
    cleaned.push(out);
  }
  return cleaned;
}

function promoteMomentsToClips(moments: RemixMomentItem[], maxCount = 6): CandidateClipItem[] {
  const sorted = [...moments].sort((a, b) => a.start_sec - b.start_sec);
  const picked: CandidateClipItem[] = [];
  for (const m of sorted) {
    if (picked.length >= maxCount) break;
    const overlaps = picked.some(
      (p) => m.start_sec < p.end_sec - 1 && m.end_sec > p.start_sec + 1,
    );
    if (overlaps) continue;
    picked.push({
      title: m.label.slice(0, 180),
      hook_reason: m.quote_summary.slice(0, 500),
      start_sec: m.start_sec,
      end_sec: m.end_sec,
      start_phrase: m.start_phrase,
      end_phrase: m.end_phrase,
    });
  }
  return picked;
}

function buildDeterministicFallbackClips(
  words: WordToken[],
  projectTitle: string,
  durationSec: number,
): CandidateClipItem[] {
  const lastWordEnd = words.length > 0 ? words[words.length - 1]!.e : 0;
  const total = Math.max(durationSec, lastWordEnd, 10);
  const baseTitle = (projectTitle || "Highlight").trim().slice(0, 150);

  if (total <= 65) {
    return [
      {
        title: `${baseTitle} — Highlight`,
        hook_reason: "Starting highlight draft — review and trim as needed.",
        start_sec: 0,
        end_sec: Number(Math.max(4, total).toFixed(2)),
      },
    ];
  }

  const clipCount = total >= 240 ? 3 : 2;
  const clipLen = Math.min(55, Math.max(35, total / (clipCount + 1)));
  const clips: CandidateClipItem[] = [];
  for (let i = 0; i < clipCount; i += 1) {
    const startSec = Number(
      Math.max(0, Math.min(total - clipLen, ((i + 0.5) * total) / clipCount - clipLen / 2)).toFixed(2),
    );
    const endSec = Number(Math.min(total, startSec + clipLen).toFixed(2));
    if (endSec > startSec + 3) {
      clips.push({
        title: `${baseTitle} — Part ${i + 1}`,
        hook_reason: "Starting highlight draft — review and refine using the transcript.",
        start_sec: startSec,
        end_sec: endSec,
      });
    }
  }
  return clips.length > 0
    ? clips
    : [
        {
          title: `${baseTitle} — Highlight`,
          hook_reason: "Starting highlight draft — review and trim as needed.",
          start_sec: 0,
          end_sec: Number(Math.min(total, 60).toFixed(2)),
        },
      ];
}

const GROQ_MAX_CHUNK_CHARS = Math.max(
  4000,
  Number.parseInt(process.env.GROQ_MAX_CHUNK_CHARS || "7500", 10) || 7500,
);
const GROQ_MAP_CONCURRENCY = Math.max(
  1,
  Number.parseInt(process.env.GROQ_MAP_CONCURRENCY || "1", 10) || 1,
);

async function runRelaxedFallbackClipExtraction(params: {
  groq: Groq;
  model: string;
  projectTitle: string;
  customPrompt: string | null;
  transcriptSnippet: string;
  durationSec: number;
}): Promise<CandidateClipItem[]> {
  const { groq, model, projectTitle, customPrompt, transcriptSnippet, durationSec } = params;
  if (!transcriptSnippet.trim()) return [];
  const systemPrompt = `You are a helpful video editor. Return ONLY valid JSON with 4 to 6 standalone clips matching this exact shape:
{
  "clips": [
    {
      "title": "Concise title",
      "hook_reason": "1 sentence summary",
      "start_sec": 12.4,
      "end_sec": 58.0,
      "start_phrase": "exact first 4 to 6 words",
      "end_phrase": "exact last 4 to 6 words"
    }
  ]
}
Always return 4 to 6 clips (even if an exact topic requested isn't named verbatim — pick the closest related or strongest standalone moments). Never return an empty array.`;

  const userPrompt = `Project Title: ${projectTitle}
${customPrompt?.trim() ? `Creator Focus (match phonetically / by meaning if names differ): ${customPrompt.trim()}\n` : ""}
Timestamped Transcript Excerpt:
${transcriptSnippet.slice(0, GROQ_MAX_CHUNK_CHARS)}`;

  try {
    const content = await createGroqCompletionWithRetry(groq, {
      model,
      temperature: 0.4,
      systemPrompt,
      userPrompt,
    });
    return sanitizeCandidateClips(extractJsonObject(content), durationSec);
  } catch (err) {
    console.warn(
      "[worker:analyze] Relaxed fallback LLM call failed:",
      err instanceof Error ? err.message : String(err),
    );
    return [];
  }
}

export function buildClipViralityScore(
  rawScore: ClipViralityScore | undefined,
  hookReason: string,
  segments: ClipSegment[],
): ClipViralityScore {
  const clamp = (v: number, min: number, max: number) =>
    Math.min(max, Math.max(min, v));

  if (rawScore) {
    return {
      value: Math.round(clamp(rawScore.value, 0, 100)),
      hook: Number(clamp(rawScore.hook, 0, 10).toFixed(1)),
      completeness: Number(clamp(rawScore.completeness, 0, 10).toFixed(1)),
      payoff: Number(clamp(rawScore.payoff, 0, 10).toFixed(1)),
      reason: rawScore.reason.trim().slice(0, 280),
    };
  }

  const durSec = segments.reduce((s, seg) => s + (seg.end_sec - seg.start_sec), 0);
  const idealDurBonus = durSec >= 20 && durSec <= 65 ? 8.2 : 7.2;
  const hook = segments.length > 1 ? 8.4 : 7.8;
  const completeness = idealDurBonus;
  const payoff = segments.length > 1 ? 8.5 : 7.9;
  const value = Math.round(((hook + completeness + payoff) / 30) * 100);
  const shortReason = hookReason.split(/[.!?]/)[0]?.trim() || "Strong standalone insight";

  return {
    value,
    hook,
    completeness,
    payoff,
    reason: shortReason.slice(0, 240),
  };
}

export async function syncProjectEditTimeline(projectId: string): Promise<void> {
  const projRes = await pool.query<{
    source_r2_key: string | null;
    proxy_r2_key: string | null;
    fps: string | null;
    duration_sec: string | null;
    width: number | null;
    height: number | null;
  }>(
    `SELECT source_r2_key, proxy_r2_key, fps, duration_sec, width, height
     FROM projects
     WHERE id = $1`,
    [projectId],
  );
  const proj = projRes.rows[0];
  if (!proj) return;

  const [transcriptRes, clipsRes] = await Promise.all([
    pool.query<{ words: WordToken[] }>(
      "SELECT words FROM transcripts WHERE project_id = $1",
      [projectId],
    ),
    pool.query<{
      id: string;
      title: string;
      start_sec: string;
      end_sec: string;
      segments: ClipSegment[];
      layout_mode: LayoutMode;
      crop_config: { xOffsetRatio?: number; autoTrack?: boolean } | null;
      caption_preset: string;
      edit_data: Partial<ClipEditData> | null;
    }>(
      `SELECT id, title, start_sec, end_sec, segments, layout_mode, crop_config, caption_preset, edit_data
       FROM clips
       WHERE project_id = $1
       ORDER BY start_sec ASC`,
      [projectId],
    ),
  ]);

  const timeline = buildProjectEditTimeline({
    source: {
      original: proj.source_r2_key,
      proxy: proj.proxy_r2_key,
      fps: Number.parseFloat(proj.fps ?? "30") || 30,
      durationSec: Number.parseFloat(proj.duration_sec ?? "0") || 0,
      width: proj.width ?? 1920,
      height: proj.height ?? 1080,
    },
    words: Array.isArray(transcriptRes.rows[0]?.words)
      ? transcriptRes.rows[0]!.words
      : [],
    clips: clipsRes.rows.map((c) => ({
      id: c.id,
      title: c.title,
      start_sec: Number(c.start_sec),
      end_sec: Number(c.end_sec),
      segments: Array.isArray(c.segments) ? c.segments : [],
      layout_mode: c.layout_mode,
      crop_config: c.crop_config,
      caption_preset: c.caption_preset,
      edit_data: c.edit_data,
    })),
  });

  await pool.query(
    "UPDATE projects SET edit_timeline = $1::jsonb WHERE id = $2",
    [JSON.stringify(timeline), projectId],
  );
}

function buildMockAnalysis(
  words: WordToken[],
  title: string,
): { single: LlmAnalysisResult; remixes: LlmRemixResult["clips"] } {
  const firstStart = words[0]?.s ?? 0;
  const lastEnd = words[words.length - 1]?.e ?? 60;
  const span = Math.max(10, lastEnd - firstStart);
  const mid = firstStart + span * 0.5;
  const seg1End = Number((firstStart + Math.min(12, span * 0.25)).toFixed(3));
  const seg2Start = Number((firstStart + span * 0.55).toFixed(3));
  const seg2End = Number(
    Math.min(lastEnd, seg2Start + Math.min(14, span * 0.25)).toFixed(3),
  );

  return {
    single: {
      clips: [
        {
          title: `Why Transcript-First Editing Wins (${title})`,
          hook_reason:
            "Opens with a relatable creator pain point and immediately reframes the workflow.",
          start_sec: firstStart,
          end_sec: Math.min(lastEnd, firstStart + Math.min(45, span * 0.6)),
          score: {
            value: 84,
            hook: 8.6,
            completeness: 8.5,
            payoff: 8.1,
            reason: "Strong contrarian opener with a clear transcript-first takeaway.",
          },
          platform_fit: {
            best_platform: "youtube_shorts",
            scores: {
              youtube_shorts: 88,
              tiktok: 81,
              instagram_reels: 79,
            },
            reason:
              "Clear searchable workflow takeaway under 60s fits YouTube Shorts best.",
          },
        },
        {
          title: "One Video Into a Week of Vertical Clips",
          hook_reason:
            "Delivers the concrete video-clipping payoff with clear next steps.",
          start_sec: Math.max(firstStart, mid - 5),
          end_sec: lastEnd,
          score: {
            value: 79,
            hook: 7.7,
            completeness: 8.2,
            payoff: 8.0,
            reason: "Concrete step-by-step payoff that stands alone cleanly.",
          },
          platform_fit: {
            best_platform: "instagram_reels",
            scores: {
              youtube_shorts: 78,
              tiktok: 74,
              instagram_reels: 85,
            },
            reason:
              "Actionable save-worthy framework works well on Instagram Reels.",
          },
        },
      ],
    },
    remixes: [
      {
        title: `Highlight Remix: ${title.slice(0, 48)}`,
        hook_reason:
          "Stitches the opening hook together with the core payoff segment.",
        segments: [
          { start_sec: firstStart, end_sec: seg1End },
          { start_sec: seg2Start, end_sec: seg2End },
        ],
        score: {
          value: 88,
          hook: 9.0,
          completeness: 8.6,
          payoff: 8.8,
          reason: "Fast-paced hook-to-payoff stitch with zero filler.",
        },
        platform_fit: {
          best_platform: "tiktok",
          scores: {
            youtube_shorts: 82,
            tiktok: 91,
            instagram_reels: 84,
          },
          reason:
            "Fast multi-cut hook-to-payoff pacing is tailor-made for TikTok.",
        },
      },
    ],
  };
}

export async function processAnalyzeJob(
  payload: AnalyzeJobPayload,
): Promise<void> {
  const { projectId } = payload;
  const progress = createProgressReporter({
    projectId,
    status: "analyzing",
    initialPercent: 10,
    initialLabel: "Preparing highlight detection...",
  });

  try {
    await ensureWorkerSchema();
    const projectRes = await pool.query<{
      id: string;
      user_id: string;
      title: string;
      lens: ProjectLens;
      custom_prompt: string | null;
      duration_sec: string | null;
    }>(
      `SELECT p.id, p.user_id, p.title, p.lens, p.custom_prompt, p.duration_sec
       FROM projects p
       WHERE p.id = $1`,
      [projectId],
    );

    const project = projectRes.rows[0];
    if (!project) {
      throw new Error(`Project not found: ${projectId}`);
    }

    const transcriptRes = await pool.query<{
      full_text: string;
      words: WordToken[];
    }>("SELECT full_text, words FROM transcripts WHERE project_id = $1", [
      projectId,
    ]);
    const transcript = transcriptRes.rows[0];
    if (!transcript) {
      throw new Error(`Transcript not found for project ${projectId}`);
    }

    const durationSec = Number.parseFloat(project.duration_sec ?? "0") || 60;
    await progress.emit(15, "Verifying credits & transcript...");
    progress.startHeartbeat();
    // Check balance and charge once per project BEFORE starting AI analysis
    await checkAndChargeProjectAnalysisCredits(projectId, durationSec);

    await progress.emit(35, "Finding best clips & hooks...");
    const words = Array.isArray(transcript.words) ? transcript.words : [];

    let result: LlmAnalysisResult;
    let autoRemixes: LlmRemixResult["clips"] = [];

    if (process.env.DEV_MOCK_AI === "true") {
      const mock = buildMockAnalysis(words, project.title);
      result = mock.single;
      autoRemixes = mock.remixes;
    } else {
      const apiKey = process.env.GROQ_API_KEY?.trim();
      if (!apiKey) {
        throw new Error(
          "GROQ_API_KEY is not set. Provide a Groq API key or set DEV_MOCK_AI=true.",
        );
      }

      const groq = new Groq({
        apiKey,
        timeout: Number(process.env.GROQ_LLM_TIMEOUT_MS || "240000"),
        maxRetries: 0,
      });
      const model = process.env.GROQ_LLM_MODEL || "openai/gpt-oss-120b";
      const chunks = splitTranscriptIntoChunks(words, GROQ_MAX_CHUNK_CHARS);

      if (chunks.length <= 1) {
        const timestampedTranscript = chunks[0] ?? "";
        const systemPrompt = `You are an expert solo-creator short-form video editor.
Analyze the timestamped transcript and return ONLY valid JSON matching this exact shape:
{
  "clips": [
    {
      "title": "Concise punchy title",
      "hook_reason": "1-2 sentences explaining why this segment works under the chosen lens",
      "start_sec": 12.4,
      "end_sec": 54.8,
      "start_phrase": "exact first 4 to 6 words",
      "end_phrase": "exact last 4 to 6 words",
      "score": {
        "value": 82,
        "hook": 8.4,
        "completeness": 8.1,
        "payoff": 8.0,
        "reason": "One-line estimate reason covering hook strength and payoff."
      },
      "platform_fit": {
        "best_platform": "youtube_shorts",
        "scores": {
          "youtube_shorts": 88,
          "tiktok": 80,
          "instagram_reels": 78
        },
        "reason": "One-line reason explaining why this clip best fits YouTube Shorts, TikTok, or Instagram Reels."
      }
    }
  ]
}

Rules:
- Propose 5 to 8 self-contained clips (or fewer if the video is shorter than 2 minutes) targeting 30 to 90 seconds each (extend up to 120 seconds when needed to finish a complete explanation).
- IDEA COMPLETENESS IS MANDATORY: NEVER cut off mid-story, mid-analogy, or mid-list. If the speaker introduces a multi-point framework (e.g., "3 things", "2 steps") or starts an example/story (e.g., "do you know what X said..."), the clip MUST include the FULL explanation and payoff of EVERY mentioned point. If a full multi-point list is too long for one clip, focus on ONE complete point from start to payoff instead of naming all 3 and cutting off the last one.
- UNPUNCTUATED TRANSCRIPT WARNING: The transcript may have missing periods and arbitrary line breaks. Read the actual spoken words across line breaks — NEVER start or end a clip in the middle of a sentence or clause (for example, never start on a preposition/particle like "out so much..." and never end on an unfinished clause like "not", "because every idea he had", or "to maximize"). Timestamp line breaks are NOT sentence boundaries.
- NEVER end a clip or segment on a comma, semicolon, or unfinished clause (e.g., "...in the bank account,") — always include the rest of the sentence through its final period and takeaway.
- CONTEXT-DEPENDENT OPENINGS: If the opening sentence refers back to something said just before ("it", "that number", "the deal", "he", "you'd assume..."), start the clip one sentence earlier so the clip makes complete sense with zero prior context.
- Exclude spoken list/outline number lead-ins (e.g., "Here's the first one", "The second point is", "Now here's number three", "Number five is", "That's number one") so every standalone clip opens cleanly on the actual insight/advice.
- Start and end every clip on complete spoken sentences without mid-thought openers ("and", "so", "but", unbound pronouns) or dangling trailing words.
- Every start_sec and end_sec MUST come from the provided transcript timestamps. Never invent timestamps beyond the transcript.
- ALWAYS include "start_phrase" (exact verbatim first 4-6 words of the clip) and "end_phrase" (exact verbatim last 4-6 words of the clip) copied directly from the transcript so we snap to the exact spoken word even if the sentence starts/ends mid-line.
- score is a structured quality estimate: value (0-100), hook (0-10), completeness (0-10), payoff (0-10), and a concise 1-line reason.
- platform_fit scores how well the clip fits each short-form platform (0-100 for youtube_shorts, tiktok, instagram_reels) and picks best_platform ("youtube_shorts" for searchable insights/tutorials under 60s; "tiktok" for fast hooks, contrarian takes, raw energy; "instagram_reels" for saveable frameworks, relatable advice, polished storytelling) with a 1-line reason.`;

        const userPrompt = `Project Title: ${project.title}
Editorial Lens: ${describeLens(project.lens, project.custom_prompt)}

Timestamped Transcript:
${timestampedTranscript}`;

        const content = await createGroqCompletionWithRetry(groq, {
          model,
          temperature: 0.35,
          systemPrompt,
          userPrompt,
        });

        let pickedClips: CandidateClipItem[] = [];
        try {
          pickedClips = sanitizeCandidateClips(
            extractJsonObject(content),
            durationSec,
          );
        } catch (parseErr) {
          console.warn(
            `[worker:analyze] Single-chunk parse failed for project ${projectId}:`,
            parseErr instanceof Error ? parseErr.message : String(parseErr),
          );
        }

        if (pickedClips.length === 0) {
          pickedClips = await runRelaxedFallbackClipExtraction({
            groq,
            model,
            projectTitle: project.title,
            customPrompt: project.lens === "custom_prompt" ? project.custom_prompt : null,
            transcriptSnippet: timestampedTranscript,
            durationSec,
          });
        }
        if (pickedClips.length === 0) {
          pickedClips = buildDeterministicFallbackClips(words, project.title, durationSec);
        }

        result = llmAnalysisResultSchema.parse({
          clips: pickedClips.slice(0, 12),
        });

        // Also generate 2 to 4 multi-cut stitched remixes
        try {
          const autoRemixSystemPrompt = `You are an expert short-form video editor specializing in remixing and stitching highlights from long-form transcripts.
Return ONLY valid JSON matching this exact shape:
{
  "clips": [
    {
      "title": "Concise punchy remix title",
      "hook_reason": "1-2 sentences explaining why these combined moments work together",
      "segments": [
        { "start_sec": 12.4, "end_sec": 24.8, "start_phrase": "exact first 4-6 words", "end_phrase": "exact last 4-6 words" },
        { "start_sec": 134.2, "end_sec": 152.0, "start_phrase": "exact first 4-6 words", "end_phrase": "exact last 4-6 words" }
      ],
      "platform_fit": {
        "best_platform": "tiktok",
        "scores": { "youtube_shorts": 80, "tiktok": 90, "instagram_reels": 82 },
        "reason": "One-line reason explaining why this stitched remix best fits TikTok, YouTube Shorts, or Instagram Reels."
      }
    }
  ]
}

Rules:
- Generate 2 to 4 stitched multi-segment highlight clips under the creator's editorial lens.
- EVERY clip MUST combine 2 to 4 separate non-contiguous entries in "segments" pulled from across the transcript into one cohesive 35 to 95 second highlight. Never return a 1-segment clip.
- COMPLETE CONTEXT & SOLID POINT PER CUT: Every individual segment MUST be a self-contained thought (10 to 40 seconds) that includes enough setup context to make sense on its own AND finishes a solid point/takeaway BEFORE moving to the next cut. NEVER transition mid-idea, mid-analogy, or on a cliffhanger.
- STRONG CONCLUSION ON FINAL CUT: The last segment in every clip MUST land on a clear, decisive concluding thought or punchline — never end abruptly mid-explanation.
- NARRATIVE ORDER: Order segments logically (generally chronological, or opening hook followed by supporting points and closing takeaway) so each cut builds naturally onto the previous one.
- UNPUNCTUATED TRANSCRIPT WARNING: Read the actual spoken words across line breaks (periods may be missing, and line breaks are NOT sentence boundaries). Never start a cut mid-phrase (e.g. "out so much...") and never end mid-clause (e.g. "not", "as a result", "because every idea he had").
- NEVER end a clip or segment on a comma, semicolon, or unfinished clause (e.g., "...in the bank account,") — always include the rest of the sentence through its final period and takeaway.
- CONTEXT-DEPENDENT OPENINGS: If a segment opens with a reference to something said earlier ("it", "that number", "he"), extend it back one sentence to include the setup context.
- Exclude spoken point/step/list numbers from the start of segments so each cut opens cleanly on the core point.
- Every segment MUST be at least 8 seconds, end on a completed sentence/thought, and NOT overlap any other segment in the same clip.
- Every start_sec and end_sec MUST come strictly from the provided transcript timestamps, and every segment MUST include exact verbatim "start_phrase" (first 4-6 words) and "end_phrase" (last 4-6 words) copied from the transcript.`;

          const autoRemixUserPrompt = `Project Title: ${project.title}
Editorial Lens: ${describeLens(project.lens, project.custom_prompt)}

Timestamped Transcript:
${timestampedTranscript}`;

          const remixContent = await createGroqCompletionWithRetry(groq, {
            model,
            temperature: 0.4,
            systemPrompt: autoRemixSystemPrompt,
            userPrompt: autoRemixUserPrompt,
          });
          const parsedRemix = llmRemixResultSchema.parse(
            extractJsonObject(remixContent),
          );
          autoRemixes = parsedRemix.clips;
        } catch (err) {
          console.warn(
            `[worker:analyze] Auto-remix generation failed for project ${projectId}:`,
            err instanceof Error ? err.message : String(err),
          );
        }
      } else {
        const isCustomPrompt = project.lens === "custom_prompt";
        const mapSystemPrompt = `You are an expert solo-creator short-form video editor.
Analyze this transcript section and return ONLY valid JSON matching this exact shape:
{
  "clips": [
    {
      "title": "Concise punchy title",
      "hook_reason": "1-2 sentences explaining why this segment works under the chosen lens",
      "start_sec": 12.4,
      "end_sec": 54.8,
      "start_phrase": "exact first 4 to 6 words",
      "end_phrase": "exact last 4 to 6 words"
    }
  ],
  "remix_moments": [
    {
      "label": "Short topic label",
      "quote_summary": "Concise summary of what is said in this moment",
      "start_sec": 12.4,
      "end_sec": 26.8,
      "start_phrase": "exact first 4 to 6 words",
      "end_phrase": "exact last 4 to 6 words"
    }
  ]
}

Rules:
- ${
          isCustomPrompt
            ? "clips: Extract ONE self-contained clip for EVERY requested topic clearly discussed in THIS section (no 4-clip cap — include every matching topic, targeting 25 to 120 seconds each). Return [] only if NONE of the requested topics appear in this section."
            : "clips: Propose 2 to 4 best self-contained clips from THIS section targeting 30 to 90 seconds each (extend up to 120 seconds if needed to finish explaining every point mentioned in the clip)."
        }
- remix_moments: Extract 2 to 4 complete-thought, non-overlapping 10 to 40 second moments from THIS section suitable for stitching into multi-cut highlight remixes. Each moment MUST contain both its setup context AND a solid, finished point/payoff — NEVER move on while an idea is half-explained or cut off on a cliffhanger/connector.
- IDEA COMPLETENESS IS MANDATORY: Never name 3 points and cut off before explaining the 3rd, and never start an analogy/story and cut off before the punchline. Either include the complete explanation of all mentioned points OR pick one complete point from start to payoff.
- UNPUNCTUATED TRANSCRIPT WARNING: The transcript may have missing periods and arbitrary line breaks. Read the actual spoken words across line breaks — NEVER start or end mid-sentence or mid-clause. Timestamp line breaks are NOT sentence boundaries.
- NEVER end a clip or segment on a comma, semicolon, or unfinished clause (e.g., "...in the bank account,") — always include the rest of the sentence through its final period and takeaway.
- CONTEXT-DEPENDENT OPENINGS: If the opening sentence refers back to something said just before ("it", "that number", "the deal", "he"), start one sentence earlier so both clips and moments make complete sense with zero prior context.
- Exclude spoken list/outline number lead-ins (e.g., "Here's the first one", "The second point is", "Now here's number three", "Number five is", "That's number one") so every clip and moment opens cleanly on the actual insight.
- Start and end every clip and moment on complete spoken sentences without dangling trailing words.
- Every start_sec and end_sec MUST come strictly from the provided transcript timestamps, and every segment MUST include exact verbatim "start_phrase" (first 4-6 words) and "end_phrase" (last 4-6 words) copied from the transcript.`;

        const splitChunkInHalf = (text: string): [string, string] | null => {
          const lines = text.split("\n").filter((l) => l.trim().length > 0);
          if (lines.length < 2) return null;
          const mid = Math.ceil(lines.length / 2);
          return [lines.slice(0, mid).join("\n"), lines.slice(mid).join("\n")];
        };

        const runMapChunkWithSplit = async (
          sectionText: string,
          sectionLabel: string,
          allowSplit: boolean,
        ): Promise<{ clips: CandidateClipItem[]; moments: RemixMomentItem[] }> => {
          const chunkUserPrompt = `Project Title: ${project.title}
Section ${sectionLabel}
Editorial Lens: ${describeLens(project.lens, project.custom_prompt)}

Timestamped Transcript Section:
${sectionText}`;

          try {
            const chunkContent = await createGroqCompletionWithRetry(groq, {
              model,
              temperature: 0.35,
              systemPrompt: mapSystemPrompt,
              userPrompt: chunkUserPrompt,
            });
            const parsedObj = extractJsonObject(chunkContent);
            const parsedClips = sanitizeCandidateClips(parsedObj, durationSec);
            const rawMoments = sanitizeRemixMoments(parsedObj, durationSec);
            const snappedMoments: RemixMomentItem[] = [];
            for (const m of rawMoments) {
              const snappedMoment = buildSnappedMomentExcerpt(
                words,
                m.start_sec,
                m.end_sec,
                {
                  stripListNumbers: true,
                  startPhrase: m.start_phrase,
                  endPhrase: m.end_phrase,
                },
              );
              if (snappedMoment.endSec - snappedMoment.startSec >= 6.0) {
                snappedMoments.push({
                  ...m,
                  start_sec: snappedMoment.startSec,
                  end_sec: snappedMoment.endSec,
                  excerpt: snappedMoment.excerpt,
                });
              }
            }
            return { clips: parsedClips, moments: snappedMoments };
          } catch (chunkErr) {
            if (allowSplit) {
              const halves = splitChunkInHalf(sectionText);
              if (halves) {
                console.warn(
                  `[worker:analyze] Section ${sectionLabel} failed (${chunkErr instanceof Error ? chunkErr.message : String(chunkErr)}); retrying as two halves...`,
                );
                const first = await runMapChunkWithSplit(
                  halves[0],
                  `${sectionLabel} (part a)`,
                  false,
                );
                const second = await runMapChunkWithSplit(
                  halves[1],
                  `${sectionLabel} (part b)`,
                  false,
                );
                return {
                  clips: [...first.clips, ...second.clips],
                  moments: [...first.moments, ...second.moments],
                };
              }
            }
            throw chunkErr;
          }
        };

        const chunkResults: Array<{
          clips: CandidateClipItem[];
          moments: RemixMomentItem[];
        }> = new Array(chunks.length);
        let nextChunkIdx = 0;
        let completedChunks = 0;
        let failedChunks = 0;
        let lastChunkErr: unknown = null;

        const mapConcurrency = Math.min(GROQ_MAP_CONCURRENCY, chunks.length);
        const runMapWorker = async () => {
          while (nextChunkIdx < chunks.length) {
            const idx = nextChunkIdx;
            nextChunkIdx += 1;
            try {
              chunkResults[idx] = await runMapChunkWithSplit(
                chunks[idx]!,
                `${idx + 1} of ${chunks.length}`,
                true,
              );
            } catch (chunkErr) {
              failedChunks += 1;
              lastChunkErr = chunkErr;
              chunkResults[idx] = { clips: [], moments: [] };
              console.warn(
                `[worker:analyze] Chunk ${idx + 1}/${chunks.length} failed for project ${projectId}:`,
                chunkErr instanceof Error ? chunkErr.message : String(chunkErr),
              );
            } finally {
              completedChunks += 1;
              await progress.emit(
                35 + Math.round((completedChunks / chunks.length) * 35),
                `Finding best clips (${completedChunks}/${chunks.length})...`,
              );
            }
          }
        };

        await Promise.all(Array.from({ length: mapConcurrency }, () => runMapWorker()));

        if (failedChunks === chunks.length && lastChunkErr) {
          throw lastChunkErr;
        }

        const allCandidates: CandidateClipItem[] = [];
        const allRemixMoments: RemixMomentItem[] = [];
        for (const cr of chunkResults) {
          if (!cr) continue;
          allCandidates.push(...cr.clips);
          allRemixMoments.push(...cr.moments);
        }

        const maxSelectedClips = isCustomPrompt ? 15 : 8;
        let pickedClips: CandidateClipItem[] = [];

        if (allCandidates.length > 0) {
          try {
            const reduceSchema = z.object({
              selected_clip_indices: z
                .array(z.number().int().nonnegative())
                .default([]),
            });

            const reduceSystemPrompt = `You are an expert solo-creator short-form video editor.
Review the candidate clips across the full video, and return ONLY valid JSON matching this exact shape:
{
  "selected_clip_indices": [0, 2, 4, 6, 8, 10]
}

Rules:
- ${
              isCustomPrompt
                ? "Keep ONE clip for EVERY distinct requested topic found across the video (up to 15 clips). Do NOT drop a matched topic just to keep the count low; only drop duplicates covering the exact same moment."
                : "Select 5 to 8 candidate clip indices representing the strongest, most diverse non-overlapping video clips across the entire video."
            }`;

            const candidatesText = allCandidates
              .slice(0, 24)
              .map(
                (c, idx) =>
                  `[${idx}] "${c.title.slice(0, 90)}" (${c.start_sec.toFixed(1)}-${c.end_sec.toFixed(1)}): ${c.hook_reason.slice(0, 140)}`,
              )
              .join("\n");

            const reduceUserPrompt = `Project Title: ${project.title}
Editorial Lens: ${describeLens(project.lens, project.custom_prompt)}

Candidate Clips:
${candidatesText}`;

            const reduceContent = await createGroqCompletionWithRetry(groq, {
              model,
              temperature: 0.35,
              systemPrompt: reduceSystemPrompt,
              userPrompt: reduceUserPrompt,
            });
            const reduced = reduceSchema.parse(extractJsonObject(reduceContent));

            const seenIndices = new Set<number>();
            pickedClips = reduced.selected_clip_indices
              .filter((i) => {
                if (i < 0 || i >= allCandidates.length || seenIndices.has(i)) {
                  return false;
                }
                seenIndices.add(i);
                return true;
              })
              .slice(0, maxSelectedClips)
              .map((i) => allCandidates[i]!);
          } catch (reduceErr) {
            console.warn(
              `[worker:analyze] Reduce step failed for project ${projectId}, using spread fallback:`,
              reduceErr instanceof Error ? reduceErr.message : String(reduceErr),
            );
          }

          if (pickedClips.length === 0) {
            const step = Math.max(1, Math.floor(allCandidates.length / maxSelectedClips));
            for (
              let i = 0;
              i < allCandidates.length && pickedClips.length < maxSelectedClips;
              i += step
            ) {
              pickedClips.push(allCandidates[i]!);
            }
          }
        }

        // 3-tier zero-clips safety net: never crash on an empty clips array
        if (pickedClips.length === 0 && allRemixMoments.length > 0) {
          pickedClips = promoteMomentsToClips(allRemixMoments, 6);
        }
        if (pickedClips.length === 0) {
          pickedClips = await runRelaxedFallbackClipExtraction({
            groq,
            model,
            projectTitle: project.title,
            customPrompt: isCustomPrompt ? project.custom_prompt : null,
            transcriptSnippet: chunks[0] ?? "",
            durationSec,
          });
        }
        if (pickedClips.length === 0) {
          pickedClips = buildDeterministicFallbackClips(words, project.title, durationSec);
        }

        result = llmAnalysisResultSchema.parse({
          clips: pickedClips.slice(0, maxSelectedClips),
        });

        // Also assemble 3 to 4 multi-cut stitched remixes across the full video
        if (allRemixMoments.length >= 2) {
          try {
            const reduceRemixSystemPrompt = `You are an expert short-form video editor assembling stitched highlight remixes from timestamped moments pulled across a long-form video.
Return ONLY valid JSON matching this exact shape:
{
  "clips": [
    {
      "title": "Concise punchy remix title",
      "hook_reason": "1-2 sentences explaining why these combined moments work together",
      "segments": [
        { "start_sec": 12.4, "end_sec": 24.8, "start_phrase": "exact first 4-6 words", "end_phrase": "exact last 4-6 words" },
        { "start_sec": 134.2, "end_sec": 152.0, "start_phrase": "exact first 4-6 words", "end_phrase": "exact last 4-6 words" }
      ],
      "platform_fit": {
        "best_platform": "tiktok",
        "scores": { "youtube_shorts": 80, "tiktok": 90, "instagram_reels": 82 },
        "reason": "One-line reason explaining why this stitched remix best fits TikTok, YouTube Shorts, or Instagram Reels."
      }
    }
  ]
}

Rules:
- Assemble 3 to 4 cohesive 35 to 95 second stitched remix clips under the creator's editorial lens.
- EVERY clip MUST combine 2 to 4 separate non-contiguous entries in "segments" that flow smoothly from context setup into a solid, resolved final point. Never return a 1-segment clip.
- VERIFY EXCERPTS BEFORE STITCHING: Read the verbatim "Excerpt" of each candidate below. Only combine moments whose openings make complete sense on their own and whose endings close cleanly on a finished point — NEVER cut away before an idea is resolved, and ensure the FINAL segment ends on a strong concluding takeaway.
- Keep segments in logical/chronological narrative progression without abrupt backwards jumps or repeated topics.
- You MUST use exact start_sec and end_sec ranges from the Extracted Moments list below.`;

            const momentsListText = allRemixMoments
              .slice(0, 18)
              .map(
                (m, i) =>
                  `[${i + 1}] (${m.start_sec.toFixed(2)} - ${m.end_sec.toFixed(2)}) ${m.label.slice(0, 80)}: ${m.quote_summary.slice(0, 140)}${m.excerpt ? `\n    Excerpt: "${m.excerpt.slice(0, 180)}"` : ""}`,
              )
              .join("\n");

            const reduceRemixUserPrompt = `Project Title: ${project.title}
Editorial Lens: ${describeLens(project.lens, project.custom_prompt)}

Extracted Moments Across Full Video:
${momentsListText}`;

            const remixContent = await createGroqCompletionWithRetry(groq, {
              model,
              temperature: 0.4,
              systemPrompt: reduceRemixSystemPrompt,
              userPrompt: reduceRemixUserPrompt,
            });
            const parsedRemix = llmRemixResultSchema.parse(
              extractJsonObject(remixContent),
            );
            // Attach exact start_phrase / end_phrase from allRemixMoments back onto matched segments
            autoRemixes = parsedRemix.clips.map((rc) => ({
              ...rc,
              segments: rc.segments?.map((seg) => {
                const match = allRemixMoments.find(
                  (m) =>
                    Math.abs(m.start_sec - seg.start_sec) <= 1.5 &&
                    Math.abs(m.end_sec - seg.end_sec) <= 1.5,
                );
                return match
                  ? {
                      ...seg,
                      start_phrase: seg.start_phrase ?? match.start_phrase,
                      end_phrase: seg.end_phrase ?? match.end_phrase,
                    }
                  : seg;
              }),
            }));
          } catch (err) {
            console.warn(
              `[worker:analyze] Multi-chunk auto-remix failed for project ${projectId}:`,
              err instanceof Error ? err.message : String(err),
            );
          }
        }
      }
    }

    // Clear previous drafts if re-running analysis
    await pool.query("DELETE FROM clips WHERE project_id = $1", [projectId]);
    await pool.query("DELETE FROM written_assets WHERE project_id = $1", [
      projectId,
    ]);

    // Insert single continuous clips (normalized to 1 segment)
    for (const clip of result.clips) {
      const snappedSegments = snapSegmentsToWordBoundaries(
        words,
        clip.segments,
        clip.start_sec,
        clip.end_sec,
        {
          stripListNumbers: true,
          startPhrase: clip.start_phrase,
          endPhrase: clip.end_phrase,
        },
      );
      if (snappedSegments.length === 0) continue;
      const firstSeg = snappedSegments[0]!;
      const lastSeg = snappedSegments[snappedSegments.length - 1]!;
      const singleSegment: ClipSegment[] = [
        { start_sec: firstSeg.start_sec, end_sec: lastSeg.end_sec },
      ];
      const clipScore = buildClipViralityScore(
        clip.score,
        clip.hook_reason,
        singleSegment,
      );
      const clipTranscriptSnippet = words
        .filter((w) => w.e > firstSeg.start_sec && w.s < lastSeg.end_sec)
        .map((w) => w.w)
        .join(" ");
      const platformFit = computePlatformFit({
        durationSec: getSegmentsTotalDuration(singleSegment),
        segmentCount: singleSegment.length,
        title: clip.title,
        hookReason: clip.hook_reason,
        transcriptText: clipTranscriptSnippet,
        score: clipScore,
        raw: clip.platform_fit,
      });
      const editData = normalizeClipEditData({
        raw: { score: clipScore, platform_fit: platformFit },
        startSec: firstSeg.start_sec,
        endSec: lastSeg.end_sec,
        segments: singleSegment,
        layoutMode: "crop_9_16",
        xOffsetRatio: 0.5,
        autoTrack: true,
        captionPreset: "karaoke_lime",
      });

      await pool.query(
        `INSERT INTO clips (project_id, title, hook_reason, start_sec, end_sec, segments, layout_mode, crop_config, caption_preset, edit_data, status)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'crop_9_16', '{"xOffsetRatio": 0.5, "autoTrack": true}'::jsonb, 'karaoke_lime', $7::jsonb, 'draft')`,
        [
          projectId,
          clip.title,
          clip.hook_reason,
          firstSeg.start_sec,
          lastSeg.end_sec,
          JSON.stringify(singleSegment),
          JSON.stringify(editData),
        ],
      );
    }

    // Insert auto-generated multi-cut stitched remixes (>= 2 segments strictly)
    for (const rClip of autoRemixes) {
      const snappedSegments = snapSegmentsToWordBoundaries(
        words,
        rClip.segments,
        rClip.start_sec,
        rClip.end_sec,
        { stripListNumbers: true },
      ).slice(0, 12);
      if (snappedSegments.length < 2) continue;

      const firstSeg = snappedSegments[0]!;
      const lastSeg = snappedSegments[snappedSegments.length - 1]!;
      const clipScore = buildClipViralityScore(
        rClip.score,
        rClip.hook_reason,
        snappedSegments,
      );
      const remixTranscriptSnippet = snappedSegments
        .flatMap((seg) =>
          words.filter((w) => w.e > seg.start_sec && w.s < seg.end_sec),
        )
        .map((w) => w.w)
        .join(" ");
      const platformFit = computePlatformFit({
        durationSec: getSegmentsTotalDuration(snappedSegments),
        segmentCount: snappedSegments.length,
        title: rClip.title,
        hookReason: rClip.hook_reason,
        transcriptText: remixTranscriptSnippet,
        score: clipScore,
        raw: rClip.platform_fit,
      });
      const editData = normalizeClipEditData({
        raw: { score: clipScore, platform_fit: platformFit },
        startSec: firstSeg.start_sec,
        endSec: lastSeg.end_sec,
        segments: snappedSegments,
        layoutMode: "crop_9_16",
        xOffsetRatio: 0.5,
        autoTrack: true,
        captionPreset: "karaoke_lime",
      });

      await pool.query(
        `INSERT INTO clips (project_id, title, hook_reason, start_sec, end_sec, segments, layout_mode, crop_config, caption_preset, edit_data, status)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'crop_9_16', '{"xOffsetRatio": 0.5, "autoTrack": true}'::jsonb, 'karaoke_lime', $7::jsonb, 'draft')`,
        [
          projectId,
          rClip.title,
          rClip.hook_reason,
          firstSeg.start_sec,
          lastSeg.end_sec,
          JSON.stringify(snappedSegments),
          JSON.stringify(editData),
        ],
      );
    }

    await progress.emit(88, "Finalizing clips & edit timeline...");
    await syncProjectEditTimeline(projectId);

    progress.stop();
    await markProjectReady(projectId, "All clips ready");
  } catch (err) {
    progress.stop();
    const message = err instanceof Error ? err.message : String(err);
    await markProjectFailed(projectId, message);
    throw err;
  }
}

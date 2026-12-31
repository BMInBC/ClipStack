import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Groq from "groq-sdk";
import { z } from "zod";
import {
  type AnalyzeJobPayload,
  buildProjectEditTimeline,
  type ClipCategory,
  type ClipEditData,
  type ClipSegment,
  type ClipViralityScore,
  computeMaxClipsForDuration,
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
  preserveManualTitlesOnReprocess,
  type ProjectLens,
  refineClipBoundaries,
  resolveWordTimestampOverlaps,
  scoreBoundaryCandidate,
  type WordToken,
} from "@clipstack/shared";
import {
  checkAndChargeProjectAnalysisCredits,
  refundProjectAnalysisCredits,
  requirePositiveDurationSec,
} from "../credits.js";
import { COLLECTIONS, newId, nowIso } from "@clipstack/shared/firestore";
import {
  downloadObjectToFile,
  editTimelineBlobKey,
  getJsonFromS3,
  putJsonToS3,
} from "@clipstack/shared/storage";
import { resolveAudioAwareSegments } from "../audio-boundaries.js";
import { db } from "../db.js";
import { type GroqCallFn, runClippingPipelineV2 } from "./pipeline-v2.js";
import {
  createProgressReporter,
  isActivePipelineRun,
  markProjectFailed,
  markProjectReady,
} from "../progress.js";
import { clearStageStart, recordStageStart, recordStageTiming } from "../stage-timings.js";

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
  try {
    return JSON.parse(slice) as unknown;
  } catch (err) {
    // Handle models that emit trailing commentary or a second JSON object after
    // the first complete {...} object (e.g. "Unexpected non-whitespace character after JSON").
    if (firstBrace !== -1) {
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (let i = firstBrace; i < cleaned.length; i += 1) {
        const ch = cleaned[i]!;
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
          continue;
        }
        if (ch === '"') {
          inString = true;
        } else if (ch === "{") {
          depth += 1;
        } else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            return JSON.parse(cleaned.slice(firstBrace, i + 1)) as unknown;
          }
        }
      }
    }
    throw err;
  }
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
    const effectiveSystemPrompt =
      jsonMode && !/json/i.test(systemPrompt) && !/json/i.test(userPrompt)
        ? `${systemPrompt}\nRespond with a valid JSON object.`
        : systemPrompt;
    try {
      const completion = await groq.chat.completions.create({
        model,
        temperature,
        ...(jsonMode ? { response_format: { type: "json_object" as const } } : {}),
        messages: [
          { role: "system", content: effectiveSystemPrompt },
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
  return {
    startSec: times.startSec,
    endSec: times.endSec,
    excerpt: spoken,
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
    return [];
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
    case "auto":
      return "Find the best standalone moments across the whole video — sharp hooks, actionable advice, contrarian views, memorable stories, and strong answers.";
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

export function buildClipViralityScore(
  rawScore: ClipViralityScore | undefined,
  hookReason: string,
  segments: ClipSegment[],
): ClipViralityScore {
  const clamp = (v: number, min: number, max: number) =>
    Math.min(max, Math.max(min, v));

  if (rawScore) {
    const isUnscored =
      rawScore.value === null || rawScore.judge_source === "default_fallback";
    return {
      value: isUnscored ? null : Math.round(clamp(rawScore.value!, 0, 100)),
      hook:
        !isUnscored && typeof rawScore.hook === "number"
          ? Number(clamp(rawScore.hook, 0, 10).toFixed(1))
          : null,
      completeness:
        !isUnscored && typeof rawScore.completeness === "number"
          ? Number(clamp(rawScore.completeness, 0, 10).toFixed(1))
          : null,
      payoff:
        !isUnscored && typeof rawScore.payoff === "number"
          ? Number(clamp(rawScore.payoff, 0, 10).toFixed(1))
          : null,
      ...(rawScore.relevance !== undefined
        ? {
            relevance:
              !isUnscored && typeof rawScore.relevance === "number"
                ? Number(clamp(rawScore.relevance, 0, 10).toFixed(1))
                : null,
          }
        : {}),
      reason: rawScore.reason.trim().slice(0, 280),
      ...(rawScore.judge_source ? { judge_source: rawScore.judge_source } : {}),
      ...(typeof rawScore.score_is_default === "boolean"
        ? { score_is_default: rawScore.score_is_default }
        : {}),
      ...(rawScore.defaulted_fields && rawScore.defaulted_fields.length > 0
        ? { defaulted_fields: rawScore.defaulted_fields }
        : {}),
      ...(rawScore.raw_ratings ? { raw_ratings: rawScore.raw_ratings } : {}),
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

export async function syncProjectEditTimeline(
  projectId: string,
  wordsOverride?: WordToken[],
): Promise<void> {
  const projSnap = await db.collection(COLLECTIONS.projects).doc(projectId).get();
  if (!projSnap.exists) return;
  const proj = projSnap.data() as Record<string, unknown>;

  const [transcriptWords, clipsSnap] = await Promise.all([
    wordsOverride
      ? Promise.resolve(wordsOverride)
      : (async () => {
          const tSnap = await db
            .collection(COLLECTIONS.transcripts)
            .doc(projectId)
            .get();
          const key = tSnap.data()?.words_r2_key as string | undefined;
          const blob = await getJsonFromS3<{ words?: WordToken[] }>(key);
          return Array.isArray(blob?.words) ? blob.words : [];
        })(),
    db
      .collection(COLLECTIONS.clips)
      .where("project_id", "==", projectId)
      .get(),
  ]);

  const sortedClips = clipsSnap.docs
    .map((d): Record<string, unknown> => ({ id: d.id, ...(d.data() as Record<string, unknown>) }))
    .sort((a, b) => Number(a.start_sec ?? 0) - Number(b.start_sec ?? 0));

  const timeline = buildProjectEditTimeline({
    source: {
      original: (proj.source_r2_key as string | null | undefined) ?? null,
      proxy: (proj.proxy_r2_key as string | null | undefined) ?? null,
      fps: Number.parseFloat(String(proj.fps ?? "30")) || 30,
      durationSec: Number.parseFloat(String(proj.duration_sec ?? "0")) || 0,
      width: Number(proj.width ?? 1920) || 1920,
      height: Number(proj.height ?? 1080) || 1080,
    },
    words: transcriptWords,
    clips: sortedClips.map((c) => ({
      id: String(c.id),
      title: String(c.title ?? ""),
      start_sec: Number(c.start_sec ?? 0),
      end_sec: Number(c.end_sec ?? 0),
      segments: Array.isArray(c.segments) ? (c.segments as ClipSegment[]) : [],
      layout_mode: (c.layout_mode as LayoutMode) || "crop_9_16",
      crop_config: (c.crop_config as { xOffsetRatio?: number; autoTrack?: boolean } | null) ?? null,
      caption_preset: String(c.caption_preset ?? "karaoke_lime"),
      edit_data: (c.edit_data as Partial<ClipEditData> | null) ?? null,
    })),
  });

  const timelineKey = editTimelineBlobKey(projectId);
  await putJsonToS3(timelineKey, timeline);
  await db.collection(COLLECTIONS.projects).doc(projectId).update({
    edit_timeline_r2_key: timelineKey,
    clip_count: sortedClips.length,
    updated_at: nowIso(),
  });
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

export interface ClipInsertRow {
  title: string;
  hook_reason: string;
  start_sec: number;
  end_sec: number;
  segments: ClipSegment[];
  edit_data: ClipEditData;
  category?: ClipCategory | null;
}

/**
 * Best-effort audio-aware boundary snapping for newly generated clips using the
 * project's proxy (or source) audio so Studio preview and exported MP4 share
 * identical cut starts/ends (lead-in, quietest point, and tail). Never throws;
 * falls back cleanly to transcript-snapped segments if media is unavailable.
 */
export async function refineClipsWithProjectAudio(
  projectId: string,
  clips: ClipInsertRow[],
  words: WordToken[],
  sourceDurationSec: number | null,
): Promise<ClipInsertRow[]> {
  if (clips.length === 0 || words.length === 0) return clips;
  let tempPath: string | null = null;
  try {
    const projSnap = await db.collection(COLLECTIONS.projects).doc(projectId).get();
    if (!projSnap.exists) return clips;
    const proj = projSnap.data() as Record<string, unknown>;
    const mediaKey =
      (typeof proj.proxy_r2_key === "string" && proj.proxy_r2_key) ||
      (typeof proj.source_r2_key === "string" && proj.source_r2_key) ||
      null;
    if (!mediaKey) return clips;

    tempPath = path.join(os.tmpdir(), `clipstack-snap-${projectId}-${Date.now()}.mp4`);
    await downloadObjectToFile(mediaKey, tempPath);

    const refined: ClipInsertRow[] = [];
    for (const clip of clips) {
      if (!Array.isArray(clip.segments) || clip.segments.length === 0) {
        refined.push(clip);
        continue;
      }
      const { segments: snappedSegs } = await resolveAudioAwareSegments({
        sourcePath: tempPath,
        hasAudio: true,
        words,
        rawSegments: clip.segments,
        sourceDurationSec,
      });
      if (snappedSegs.length === 0) {
        refined.push(clip);
        continue;
      }
      const nextStart = Math.min(...snappedSegs.map((s) => s.start_sec));
      const nextEnd = Math.max(...snappedSegs.map((s) => s.end_sec));
      const segsMs = snappedSegs.map((s) => ({
        start_ms: Math.max(0, Math.round(s.start_sec * 1000)),
        end_ms: Math.max(Math.round(s.start_sec * 1000) + 200, Math.round(s.end_sec * 1000)),
        ...(typeof s.start_word_idx === "number" ? { start_word_idx: s.start_word_idx } : {}),
        ...(typeof s.end_word_idx === "number" ? { end_word_idx: s.end_word_idx } : {}),
        ...(s.manual_start === true ? { manual_start: true } : {}),
        ...(s.manual_end === true ? { manual_end: true } : {}),
      }));
      refined.push({
        ...clip,
        start_sec: nextStart,
        end_sec: nextEnd,
        segments: snappedSegs,
        edit_data: {
          ...clip.edit_data,
          source_range: {
            start_ms: Math.min(...segsMs.map((s) => s.start_ms)),
            end_ms: Math.max(...segsMs.map((s) => s.end_ms)),
          },
          segments: segsMs,
          original_source_range: {
            start_ms: Math.min(...segsMs.map((s) => s.start_ms)),
            end_ms: Math.max(...segsMs.map((s) => s.end_ms)),
          },
          original_segments: segsMs.map((s) => ({ ...s })),
        },
      });
    }
    return refined;
  } catch (err) {
    console.warn(
      `[worker:analyze] Best-effort audio boundary snapping skipped for project ${projectId}:`,
      err instanceof Error ? err.message : err,
    );
    return clips;
  } finally {
    if (tempPath) {
      await rm(tempPath, { force: true }).catch(() => {});
    }
  }
}

/**
 * Replaces draft clips with valid new clips inside a single DB transaction.
 * Never touches completed/rendering/queued clips, never deletes written_assets,
 * and never deletes existing drafts when `newClips` is empty.
 */
export async function replaceDraftClipsTransactionally(
  projectId: string,
  newClips: ClipInsertRow[],
  options?: { deleteExistingDrafts?: boolean },
): Promise<number> {
  if (newClips.length === 0) return 0;
  const deleteExistingDrafts = options?.deleteExistingDrafts ?? true;
  const ts = nowIso();

  return db.runTransaction(async (tx) => {
    const existingSnap = await tx.get(
      db.collection(COLLECTIONS.clips).where("project_id", "==", projectId),
    );
    const existingDraftDocs = existingSnap.docs.filter(
      (d) => d.data()?.status === "draft",
    );

    // Protect manually edited or user-selected draft titles during reprocessing
    // and AI Remix replacement so user edits are never unexpectedly lost.
    const preservation = deleteExistingDrafts
      ? preserveManualTitlesOnReprocess(
          existingDraftDocs.map((d) => {
            const data = d.data() ?? {};
            const ed = (data.edit_data as Partial<ClipEditData> | null) ?? null;
            return {
              id: d.id,
              title: String(data.title ?? ""),
              start_sec: Number(data.start_sec ?? 0),
              end_sec: Number(data.end_sec ?? 0),
              title_edited: Boolean(ed?.title_edited),
              title_source: ed?.title_source ?? null,
            };
          }),
          newClips.map((c) => ({
            ...c,
            title_edited: Boolean(c.edit_data?.title_edited),
            title_source: c.edit_data?.title_source ?? null,
          })),
        )
      : {
          updatedNewClips: newClips.map((c) => ({
            ...c,
            title_edited: Boolean(c.edit_data?.title_edited),
            title_source: c.edit_data?.title_source ?? null,
          })),
          protectedDraftIdsToKeep: new Set<string>(),
        };

    const draftsToDelete = deleteExistingDrafts
      ? existingDraftDocs.filter(
          (d) => !preservation.protectedDraftIdsToKeep.has(d.id),
        )
      : [];
    const remainingCount = existingSnap.size - draftsToDelete.length;

    for (const draftDoc of draftsToDelete) {
      tx.delete(draftDoc.ref);
    }

    for (const clip of preservation.updatedNewClips) {
      const clipId = newId();
      const finalEditData: ClipEditData = {
        ...clip.edit_data,
        ...(clip.title_edited ? { title_edited: true } : {}),
        ...(clip.title_source ? { title_source: clip.title_source } : {}),
      };
      tx.set(db.collection(COLLECTIONS.clips).doc(clipId), {
        id: clipId,
        project_id: projectId,
        title: clip.title,
        hook_reason: clip.hook_reason,
        start_sec: clip.start_sec,
        end_sec: clip.end_sec,
        segments: clip.segments,
        layout_mode: "crop_9_16",
        crop_config: { xOffsetRatio: 0.5, autoTrack: true },
        caption_preset: "karaoke_lime",
        edit_data: finalEditData,
        status: "draft",
        category: clip.category ?? null,
        output_r2_key: null,
        srt_r2_key: null,
        created_at: ts,
      });
    }

    tx.update(db.collection(COLLECTIONS.projects).doc(projectId), {
      clip_count: remainingCount + preservation.updatedNewClips.length,
      updated_at: ts,
    });

    return preservation.updatedNewClips.length;
  });
}

export async function processAnalyzeJob(
  payload: AnalyzeJobPayload,
  options?: {
    isFinalAttempt?: boolean;
    isRetry?: boolean;
    queueWaitMs?: number;
    callGroq?: GroqCallFn;
  },
): Promise<void> {
  const { projectId, runId } = payload;
  const isFinalAttempt = options?.isFinalAttempt ?? true;
  const stageStartedAtMs = Date.now();
  let knownDurationSec: number | null = null;
  const progress = createProgressReporter({
    projectId,
    status: "analyzing",
    runId,
    initialPercent: options?.isRetry ? 0 : 10,
    initialLabel: options?.isRetry
      ? "Retrying..."
      : "Preparing highlight detection...",
  });

  try {
    if (!(await isActivePipelineRun(projectId, runId))) {
      console.log(
        `[worker:analyze] Skipping stale run ${runId} for project ${projectId}`,
      );
      return;
    }
    const projectSnap = await db.collection(COLLECTIONS.projects).doc(projectId).get();
    if (!projectSnap.exists) {
      throw new Error(`Project not found: ${projectId}`);
    }
    const pData = projectSnap.data() as Record<string, unknown>;
    const project = {
      id: projectSnap.id,
      user_id: String(pData.user_id ?? ""),
      title: String(pData.title ?? ""),
      lens: (pData.lens as ProjectLens) || "auto",
      custom_prompt: typeof pData.custom_prompt === "string" ? pData.custom_prompt : null,
      duration_sec:
        pData.duration_sec !== null && pData.duration_sec !== undefined
          ? String(pData.duration_sec)
          : null,
    };

    const transcriptSnap = await db
      .collection(COLLECTIONS.transcripts)
      .doc(projectId)
      .get();
    if (!transcriptSnap.exists) {
      throw new Error(`Transcript not found for project ${projectId}`);
    }
    const wordsKey = transcriptSnap.data()?.words_r2_key as string | undefined;
    const transcriptBlob = await getJsonFromS3<{ words?: WordToken[] }>(wordsKey);
    const rawWords = Array.isArray(transcriptBlob?.words) ? transcriptBlob.words : [];
    const overlapRes = resolveWordTimestampOverlaps(rawWords);
    if (overlapRes.overlapCount > 0) {
      console.log(
        `[worker:analyze] project=${projectId} resolved ${overlapRes.overlapCount} overlapping word timestamp(s) via midpoint fallback`,
      );
    }
    const transcript = {
      words: overlapRes.words,
    };

    // Never default missing/invalid duration to 60s; fail before charging.
    const durationSec = requirePositiveDurationSec(
      project.duration_sec,
      `project ${projectId}`,
    );
    knownDurationSec = durationSec;
    if (options?.isRetry) {
      await progress.emit(0, "Retrying...", { reset: true });
    }
    await recordStageStart(projectId, runId);
    await progress.emit(15, "Verifying credits & transcript...");
    progress.startHeartbeat();
    // Check balance and charge once per project BEFORE starting AI analysis
    await checkAndChargeProjectAnalysisCredits(projectId, durationSec);

    await progress.emit(35, "Finding best clips & hooks...");
    const words = Array.isArray(transcript.words) ? transcript.words : [];

    let readyLabel = "All clips ready";
    const clipsToInsert: ClipInsertRow[] = [];

    if (process.env.DEV_MOCK_AI === "true") {
      const mock = buildMockAnalysis(words, project.title);

      for (const clip of mock.single.clips) {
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

        clipsToInsert.push({
          title: clip.title,
          hook_reason: clip.hook_reason,
          start_sec: firstSeg.start_sec,
          end_sec: lastSeg.end_sec,
          segments: singleSegment,
          edit_data: editData,
        });
      }

      for (const rClip of mock.remixes) {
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
        const platformFit = computePlatformFit({
          durationSec: getSegmentsTotalDuration(snappedSegments),
          segmentCount: snappedSegments.length,
          title: rClip.title,
          hookReason: rClip.hook_reason,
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

        clipsToInsert.push({
          title: rClip.title,
          hook_reason: rClip.hook_reason,
          start_sec: firstSeg.start_sec,
          end_sec: lastSeg.end_sec,
          segments: snappedSegments,
          edit_data: editData,
        });
      }

      const audioSnappedClips = await refineClipsWithProjectAudio(
        projectId,
        clipsToInsert,
        words,
        durationSec,
      );
      await replaceDraftClipsTransactionally(projectId, audioSnappedClips);
    } else {
      const apiKey = process.env.GROQ_API_KEY?.trim();
      if (!apiKey && !options?.callGroq) {
        throw new Error(
          "GROQ_API_KEY is not set. Provide a Groq API key or set DEV_MOCK_AI=true.",
        );
      }

      const groq = apiKey
        ? new Groq({
            apiKey,
            timeout: Number(process.env.GROQ_LLM_TIMEOUT_MS || "240000"),
            maxRetries: 0,
          })
        : ({} as Groq);
      const model = process.env.GROQ_LLM_MODEL || "openai/gpt-oss-120b";

      const v2 = await runClippingPipelineV2({
        groq,
        model,
        projectId,
        projectTitle: project.title,
        lens: project.lens,
        customPrompt: project.custom_prompt,
        words,
        durationSec,
        maxClips: computeMaxClipsForDuration(durationSec, project.lens),
        maxRemixes: 4,
        callGroq: options?.callGroq ?? createGroqCompletionWithRetry,
        extractJson: extractJsonObject,
        onProgress: async (percent, label) => {
          await progress.emit(percent, label);
        },
      });

      const failedChunks = v2.chunkRecords.filter((c) => c.status === "failed");
      if (v2.coverage.length > 0) {
        console.log(
          `[worker:analyze:v2] Project ${projectId} topic coverage:`,
          v2.coverage.map((c) => `${c.id}:${c.status}`).join(", "),
        );
      }
      if (failedChunks.length > 0) {
        console.warn(
          `[worker:analyze:v2] Project ${projectId} partial (${failedChunks.length}/${v2.chunkRecords.length} chunks failed)`,
        );
      }

      // Honest zero-clips handling:
      // - No clips AND any call or parse failed -> analysis failed (refunds on final attempt).
      // - No clips AND every section succeeded -> "no clips found" (keeps charge).
      if (v2.selectedClips.length === 0 && (v2.partial || v2.parseOrCallError)) {
        throw new Error(
          "Analysis failed because one or more transcript sections could not be processed. Please try again.",
        );
      }

      for (const clip of v2.selectedClips) {
        const singleSegment: ClipSegment[] = [
          {
            start_sec: clip.startSec,
            end_sec: clip.endSec,
            start_word_idx: clip.startWordIdx,
            end_word_idx: clip.endWordIdx,
          },
        ];
        const hookReason = (clip.judgeReason || clip.why || "Selected clip.").slice(0, 500);
        const category = clip.category ?? null;
        const isUnscoredFallback =
          clip.judgeSource === "default_fallback" || clip.editorialScore === null;
        const clipScore: ClipViralityScore = {
          value: isUnscoredFallback ? null : clip.editorialScore,
          hook:
            !isUnscoredFallback && clip.hook !== null
              ? Number((clip.hook * 2).toFixed(1))
              : null,
          completeness:
            !isUnscoredFallback && clip.standalone !== null
              ? Number((clip.standalone * 2).toFixed(1))
              : null,
          payoff:
            !isUnscoredFallback && clip.payoff !== null
              ? Number((clip.payoff * 2).toFixed(1))
              : null,
          relevance:
            !isUnscoredFallback && clip.relevance !== null
              ? Number((clip.relevance * 2).toFixed(1))
              : null,
          reason: hookReason.slice(0, 220),
          ...(clip.judgeSource ? { judge_source: clip.judgeSource } : {}),
          ...(typeof clip.scoreIsDefault === "boolean"
            ? { score_is_default: clip.scoreIsDefault }
            : {}),
          ...(clip.defaultedFields && clip.defaultedFields.length > 0
            ? { defaulted_fields: clip.defaultedFields }
            : {}),
          ...(clip.rawRatings ? { raw_ratings: clip.rawRatings } : {}),
        };
        const platformFit = isUnscoredFallback
          ? undefined
          : computePlatformFit({
              durationSec: getSegmentsTotalDuration(singleSegment),
              segmentCount: 1,
              title: clip.title,
              hookReason,
              transcriptText: clip.text,
              score: clipScore,
              raw: {
                best_platform: clip.bestPlatform,
                reason: hookReason.slice(0, 220),
              },
            });
        const editData = normalizeClipEditData({
          raw: {
            score: clipScore,
            ...(platformFit ? { platform_fit: platformFit } : {}),
            ...(category ? { category, category_reason: hookReason } : {}),
            ...(clip.titleOptions
              ? { title_options: clip.titleOptions, title_edited: false }
              : {}),
            ...(clip.reviewFlags && clip.reviewFlags.length > 0
              ? { review_flags: clip.reviewFlags }
              : {}),
          },
          startSec: clip.startSec,
          endSec: clip.endSec,
          segments: singleSegment,
          layoutMode: "crop_9_16",
          xOffsetRatio: 0.5,
          autoTrack: true,
          captionPreset: "karaoke_lime",
        });

        clipsToInsert.push({
          title: clip.title,
          hook_reason: hookReason,
          start_sec: clip.startSec,
          end_sec: clip.endSec,
          segments: singleSegment,
          edit_data: editData,
          category,
        });
      }

      for (const rClip of v2.remixes) {
        if (rClip.segments.length < 2) continue;
        // Bounding span keeps start_sec < end_sec even when cuts play out of chronological order;
        // `segments` strictly retains play order (hook first, support(s), payoff last).
        const rangeStartSec = Math.min(...rClip.segments.map((s) => s.start_sec));
        const rangeEndSec = Math.max(...rClip.segments.map((s) => s.end_sec));
        const hookReason = (rClip.judgeReason || rClip.why).slice(0, 500);
        const remixScoreInput =
          rClip.editorialScore !== undefined && rClip.editorialScore !== null
            ? {
                value: rClip.editorialScore,
                hook:
                  rClip.hook !== undefined && rClip.hook !== null
                    ? Number((rClip.hook * 2).toFixed(1))
                    : null,
                completeness:
                  rClip.standalone !== undefined && rClip.standalone !== null
                    ? Number((rClip.standalone * 2).toFixed(1))
                    : null,
                payoff:
                  rClip.payoff !== undefined && rClip.payoff !== null
                    ? Number((rClip.payoff * 2).toFixed(1))
                    : null,
                relevance:
                  rClip.relevance !== undefined && rClip.relevance !== null
                    ? Number((rClip.relevance * 2).toFixed(1))
                    : null,
                reason: hookReason.slice(0, 220),
                ...(rClip.judgeSource ? { judge_source: rClip.judgeSource } : {}),
              }
            : undefined;
        const clipScore = buildClipViralityScore(
          remixScoreInput,
          hookReason,
          rClip.segments,
        );
        const remixTranscriptSnippet = rClip.segments
          .flatMap((seg) =>
            words.filter((w) => w.e > seg.start_sec && w.s < seg.end_sec),
          )
          .map((w) => w.w)
          .join(" ");
        const platformFit = computePlatformFit({
          durationSec: getSegmentsTotalDuration(rClip.segments),
          segmentCount: rClip.segments.length,
          title: rClip.title,
          hookReason,
          transcriptText: remixTranscriptSnippet,
          score: clipScore,
          ...(rClip.bestPlatform
            ? { raw: { best_platform: rClip.bestPlatform, reason: hookReason.slice(0, 220) } }
            : {}),
        });
        const editData = normalizeClipEditData({
          raw: {
            score: clipScore,
            platform_fit: platformFit,
            ...(rClip.titleOptions
              ? { title_options: rClip.titleOptions, title_edited: false }
              : {}),
          },
          startSec: rangeStartSec,
          endSec: rangeEndSec,
          segments: rClip.segments,
          layoutMode: "crop_9_16",
          xOffsetRatio: 0.5,
          autoTrack: true,
          captionPreset: "karaoke_lime",
        });

        clipsToInsert.push({
          title: rClip.title,
          hook_reason: rClip.why,
          start_sec: rangeStartSec,
          end_sec: rangeEndSec,
          segments: rClip.segments,
          edit_data: editData,
        });
      }

      // Only delete old draft clips when we have at least one valid replacement,
      // inside a single transaction. Never delete written_assets.
      if (!(await isActivePipelineRun(projectId, runId))) {
        progress.stop();
        console.log(
          `[worker:analyze] Run ${runId} superseded before saving clips for project ${projectId}`,
        );
        return;
      }
      const audioSnappedClips = await refineClipsWithProjectAudio(
        projectId,
        clipsToInsert,
        words,
        durationSec,
      );
      await replaceDraftClipsTransactionally(projectId, audioSnappedClips);

      if (v2.selectedClips.length === 0) {
        readyLabel = "no clips found";
      } else if (v2.partial && v2.coverage.length > 0) {
        const foundCount = v2.coverage.filter((c) => c.status === "found").length;
        readyLabel =
          failedChunks.length > 0
            ? `Partial · ${foundCount}/${v2.coverage.length} topics found (${failedChunks.length} section${failedChunks.length === 1 ? "" : "s"} failed)`
            : `Partial · ${foundCount}/${v2.coverage.length} topics found (some review steps failed)`;
      } else if (v2.partial) {
        readyLabel =
          failedChunks.length > 0
            ? `Partial · ${failedChunks.length} section${failedChunks.length === 1 ? "" : "s"} couldn't be analyzed`
            : "Partial · some review steps couldn't finish";
      } else if (v2.coverage.length > 0) {
        const foundCount = v2.coverage.filter((c) => c.status === "found").length;
        readyLabel =
          foundCount === v2.coverage.length
            ? `All ${foundCount} topics found`
            : `${foundCount}/${v2.coverage.length} topics found`;
      }
    }

    await progress.emit(92, "Finalizing clips & edit timeline...");
    if (!(await isActivePipelineRun(projectId, runId))) {
      progress.stop();
      return;
    }
    await syncProjectEditTimeline(projectId, words);

    progress.stop();
    await recordStageTiming({
      projectId,
      runId,
      stage: "analyzing",
      videoDurationSec: durationSec,
      queueWaitMs: options?.queueWaitMs,
      durationMs: Date.now() - stageStartedAtMs,
      outcome: "completed",
    });
    await clearStageStart(projectId, runId);
    await markProjectReady(projectId, readyLabel, { runId });
  } catch (err) {
    progress.stop();
    await recordStageTiming({
      projectId,
      runId,
      stage: "analyzing",
      videoDurationSec: knownDurationSec,
      queueWaitMs: options?.queueWaitMs,
      durationMs: Date.now() - stageStartedAtMs,
      outcome: "failed",
    });
    if (isFinalAttempt && (await isActivePipelineRun(projectId, runId))) {
      await clearStageStart(projectId, runId);
      const message = err instanceof Error ? err.message : String(err);
      await markProjectFailed(projectId, message, { runId });
      await refundProjectAnalysisCredits(projectId).catch((refundErr) => {
        console.error(
          `[worker:analyze] Failed to refund credits for project ${projectId}:`,
          refundErr instanceof Error ? refundErr.message : String(refundErr),
        );
      });
    }
    throw err;
  }
}

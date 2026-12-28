import type { WordToken } from "./types.js";

const MID_THOUGHT_STARTERS = new Set([
  "and",
  "so",
  "but",
  "or",
  "because",
  "also",
  "then",
  "however",
  "though",
  "while",
  "yet",
  "plus",
]);

const UNBOUND_PRONOUN_STARTERS = new Set([
  "it",
  "this",
  "that",
  "they",
  "them",
  "he",
  "she",
  "him",
  "her",
  "those",
  "these",
  "its",
  "their",
  "his",
  "hers",
]);

const MID_CLAUSE_PARTICLE_STARTERS = new Set([
  "out",
  "up",
  "down",
  "off",
  "in",
  "on",
  "at",
  "to",
  "of",
  "for",
  "with",
  "from",
  "by",
  "as",
  "than",
  "which",
  "who",
  "whom",
  "whose",
]);

const INCOMPLETE_ENDINGS = new Set([
  "and",
  "or",
  "but",
  "so",
  "because",
  "if",
  "when",
  "while",
  "that",
  "which",
  "who",
  "whom",
  "whose",
  "the",
  "a",
  "an",
  "to",
  "of",
  "in",
  "on",
  "at",
  "for",
  "with",
  "from",
  "by",
  "as",
  "into",
  "about",
  "like",
  "not",
  "no",
  "never",
  "very",
  "really",
  "just",
  "still",
  "already",
  "even",
  "every",
  "each",
  "any",
  "some",
  "my",
  "your",
  "his",
  "her",
  "our",
  "their",
  "this",
  "these",
  "those",
  "what",
  "where",
  "why",
  "how",
  "than",
  "then",
  "put",
  "get",
  "make",
  "take",
  "give",
  "say",
  "said",
  "tell",
  "told",
  "think",
  "know",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "have",
  "has",
  "had",
  "do",
  "does",
  "did",
  "will",
  "would",
  "can",
  "could",
  "should",
  "must",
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
]);

const CONTINUATION_NEXT_WORDS = new Set([
  "and",
  "or",
  "but",
  "that",
  "which",
  "who",
  "because",
  "so",
  "to",
  "of",
  "in",
  "for",
  "with",
  "as",
  "when",
  "if",
  "while",
  "until",
  "before",
  "after",
  "than",
]);

const DANGLING_TRAILING_PHRASES = [
  "as a result",
  "in fact",
  "for example",
  "for instance",
  "in other words",
  "at the same time",
  "on the other hand",
];

const UNRESOLVED_SETUP_END_PHRASES = [
  "here's why",
  "here is why",
  "here's how",
  "here is how",
  "here's the thing",
  "here is the thing",
  "the thing is",
  "the reason is",
  "let me explain",
  "let me tell you",
  "watch this",
  "listen to this",
  "check this out",
  "look at this",
  "think about it",
  "for example",
  "for instance",
  "first of all",
  "number one",
  "number two",
  "number three",
  "guess what",
];

// Spoken transcripts from Whisper often have no punctuation or capitalization,
// so sentence starts cannot rely on periods. These cues infer where a new
// sentence/clause likely begins from discourse markers, contractions, and
// filled pauses.
const FILLER_WORDS = new Set(["um", "uh", "erm", "uhh", "umm", "er", "ah"]);

const CONNECTOR_SENTENCE_OPENERS = new Set([
  "so",
  "and",
  "but",
  "because",
  "when",
  "if",
  "while",
  "though",
  "although",
  "since",
  "then",
  "now",
  "actually",
  "basically",
  "honestly",
  "look",
  "listen",
  "okay",
  "alright",
  "well",
  "plus",
  "also",
  "however",
  "instead",
  "meanwhile",
  "finally",
  "imagine",
  "remember",
  "here's",
  "there's",
  "you'd",
  "you're",
  "you've",
  "you'll",
  "i'm",
  "i'd",
  "i've",
  "we're",
  "we'd",
  "we'll",
  "they're",
  "they'd",
  "they've",
  "he's",
  "she's",
  "it's",
  "that's",
  "don't",
]);

const SUBJECT_SENTENCE_OPENERS = new Set([
  "i",
  "you",
  "we",
  "they",
  "he",
  "she",
  "it",
  "there",
  "here",
  "people",
  "everyone",
  "everybody",
  "nobody",
  "someone",
  "somebody",
  "never",
  "always",
  "what",
  "why",
  "how",
]);

const DETERMINER_LIKE_OPENERS = new Set([
  "the",
  "a",
  "an",
  "this",
  "that",
  "these",
  "those",
  "my",
  "your",
  "his",
  "her",
  "our",
  "their",
  "every",
  "all",
  "most",
  "some",
  "many",
  "one",
]);

const MID_PHRASE_PREDECESSORS = new Set([
  "of",
  "in",
  "on",
  "at",
  "to",
  "for",
  "with",
  "from",
  "by",
  "as",
  "about",
  "into",
  "onto",
  "over",
  "under",
  "between",
  "through",
  "across",
  "against",
  "during",
  "without",
  "within",
  "like",
  "than",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "have",
  "has",
  "had",
  "will",
  "would",
  "can",
  "could",
  "should",
  "and",
  "or",
  "but",
  "not",
  "very",
  "really",
  "just",
]);

function isPlausibleSentenceStart(
  words: WordToken[],
  idx: number,
  options?: { allowDeterminer?: boolean },
): boolean {
  if (idx <= 0) return true;
  const cur = words[idx]!;
  const prev = words[idx - 1]!;
  const curNorm = normalizeToken(cur.w);
  const prevNorm = normalizeToken(prev.w);

  if (FILLER_WORDS.has(curNorm)) return false;
  if (endsWithTerminalPunct(prev.w)) return true;
  if (cur.s - prev.e >= 0.45) return true;
  if (FILLER_WORDS.has(prevNorm)) return true;

  if (CONNECTOR_SENTENCE_OPENERS.has(curNorm)) return true;
  if (SUBJECT_SENTENCE_OPENERS.has(curNorm)) return true;
  if (options?.allowDeterminer && DETERMINER_LIKE_OPENERS.has(curNorm)) {
    return !MID_PHRASE_PREDECESSORS.has(prevNorm);
  }
  return false;
}

function normalizeToken(raw: string): string {
  return raw.replace(/^[^a-zA-Z0-9']+|[^a-zA-Z0-9']+$/g, "").toLowerCase();
}

const ABBREVIATIONS_WITH_PERIOD = new Set([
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

function endsWithTerminalPunct(raw: string): boolean {
  return /[.!?]["')\]]*$/.test(raw.trim());
}

function endsWithClausePunct(raw: string): boolean {
  return /[,;:\-—–]["')\]]*$/.test(raw.trim());
}

function startsWithLowercase(raw: string): boolean {
  return /^[a-z]/.test(raw.trim());
}

/**
 * Detects false/stray periods in ASR transcripts (e.g. abbreviations like "Dr.",
 * or a period immediately followed by a lowercase word within 0.45s like
 * "If you want to grow. you need consistency.").
 */
export function isFalseTerminalPunctuation(
  words: WordToken[],
  idx: number,
): boolean {
  if (idx < 0 || idx >= words.length) return false;
  const raw = words[idx]!.w.trim();
  if (!endsWithTerminalPunct(raw)) return false;

  const lower = raw.replace(/["')\]]+$/, "").toLowerCase();
  if (ABBREVIATIONS_WITH_PERIOD.has(lower)) {
    return true;
  }

  // Only suspect a stray period ('.'), not '?' or '!'
  if (raw.endsWith(".") && idx < words.length - 1) {
    const next = words[idx + 1]!;
    const gap = next.s - words[idx]!.e;
    if (startsWithLowercase(next.w) && gap < 0.45) {
      return true;
    }
  }
  return false;
}

function hasRealTerminalPunct(words: WordToken[], idx: number): boolean {
  if (idx < 0 || idx >= words.length) return false;
  return (
    endsWithTerminalPunct(words[idx]!.w) &&
    !isFalseTerminalPunctuation(words, idx)
  );
}

/**
 * Checks whether the transcript around [startIdx, endIdx] uses terminal punctuation
 * (as Groq Whisper usually outputs) vs. raw unpunctuated speech.
 */
function hasLocalTerminalPunct(
  words: WordToken[],
  centerIdx: number,
  radius = 40,
): boolean {
  const lo = Math.max(0, centerIdx - radius);
  const hi = Math.min(words.length - 1, centerIdx + radius);
  for (let i = lo; i <= hi; i++) {
    if (endsWithTerminalPunct(words[i]!.w)) return true;
  }
  return false;
}

export interface BoundaryScoreResult {
  score: number;
  startScore: number;
  endScore: number;
  penalties: string[];
}

export function scoreBoundaryCandidate(
  words: WordToken[],
  startIdx: number,
  endIdx: number,
): BoundaryScoreResult {
  const penalties: string[] = [];
  if (words.length === 0 || startIdx < 0 || endIdx >= words.length || endIdx < startIdx) {
    return { score: -100, startScore: -50, endScore: -50, penalties: ["invalid_range"] };
  }

  let startScore = 0;
  let endScore = 0;

  const firstWord = words[startIdx]!;
  const prevWord = startIdx > 0 ? words[startIdx - 1]! : null;
  const firstNorm = normalizeToken(firstWord.w);

  if (prevWord) {
    const gapBefore = firstWord.s - prevWord.e;
    const prevTerminal = hasRealTerminalPunct(words, startIdx - 1);
    const prevClausePunct = !prevTerminal && endsWithClausePunct(prevWord.w);
    const localPunct = hasLocalTerminalPunct(words, startIdx);
    const midSentenceLowerStart =
      !prevTerminal &&
      localPunct &&
      startsWithLowercase(firstWord.w) &&
      gapBefore < 1.2;

    if (prevTerminal) {
      startScore += 30;
    } else if (prevClausePunct) {
      startScore -= 38;
      penalties.push("start_after_clause_punctuation");
    } else if (midSentenceLowerStart) {
      startScore -= 30;
      penalties.push("start_mid_sentence");
    } else if (gapBefore >= 0.45) {
      startScore += 22;
    } else {
      startScore -= 25;
      penalties.push("start_mid_sentence");
    }

    if (!prevTerminal && gapBefore < 0.45) {
      if (MID_THOUGHT_STARTERS.has(firstNorm)) {
        startScore -= 35;
        penalties.push(`start_mid_thought_connector:${firstNorm}`);
      } else if (MID_CLAUSE_PARTICLE_STARTERS.has(firstNorm)) {
        startScore -= 36;
        penalties.push(`start_mid_clause_particle:${firstNorm}`);
      } else if (UNBOUND_PRONOUN_STARTERS.has(firstNorm)) {
        startScore -= 28;
        penalties.push(`start_unbound_pronoun:${firstNorm}`);
      }
    }
  } else {
    startScore += 25;
  }

  // Even after a terminal punctuation mark, avoid weak connector/particle/pronoun openings when better start nearby
  if (MID_CLAUSE_PARTICLE_STARTERS.has(firstNorm)) {
    startScore -= 24;
    if (!penalties.some((p) => p.startsWith("start_mid_clause_particle"))) {
      penalties.push(`start_mid_clause_particle:${firstNorm}`);
    }
  } else if (MID_THOUGHT_STARTERS.has(firstNorm)) {
    startScore -= 12;
    if (!penalties.some((p) => p.startsWith("start_mid_thought"))) {
      penalties.push(`start_weak_connector:${firstNorm}`);
    }
  } else if (UNBOUND_PRONOUN_STARTERS.has(firstNorm)) {
    // Check if the pronoun has no referent inside the opening words
    startScore -= 10;
    if (!penalties.some((p) => p.startsWith("start_unbound_pronoun"))) {
      penalties.push(`start_unbound_pronoun:${firstNorm}`);
    }
  }

  const lastWord = words[endIdx]!;
  const nextWord = endIdx < words.length - 1 ? words[endIdx + 1]! : null;
  const lastNorm = normalizeToken(lastWord.w);
  const lastTerminal = hasRealTerminalPunct(words, endIdx);
  const lastClausePunct = !lastTerminal && endsWithClausePunct(lastWord.w);

  if (lastTerminal) {
    endScore += 35;
  } else if (lastClausePunct) {
    endScore -= 42;
    penalties.push("end_on_clause_punctuation");
  } else if (nextWord) {
    const gapAfter = nextWord.s - lastWord.e;
    const localPunct = hasLocalTerminalPunct(words, endIdx);
    const continuesSentenceLower =
      localPunct && startsWithLowercase(nextWord.w) && gapAfter < 1.2;

    if (continuesSentenceLower) {
      // Mid-sentence breath pause in punctuated speech — do not transition before the sentence finishes
      endScore -= 32;
      penalties.push("end_before_thought_finished");
    } else if (gapAfter >= 0.48) {
      endScore += 22;
    } else if (gapAfter >= 0.28) {
      endScore += 10;
    } else {
      endScore -= 25;
      penalties.push("end_before_thought_finished");
    }
  } else {
    endScore += 15;
  }

  if (!lastTerminal && INCOMPLETE_ENDINGS.has(lastNorm)) {
    endScore -= 40;
    penalties.push(`end_dangling_word:${lastNorm}`);
  }

  // Penalize stopping right before a lowercase continuation word (e.g. "...wake up | and you still...")
  if (!lastTerminal && nextWord) {
    const gapAfter = nextWord.s - lastWord.e;
    const nextNorm = normalizeToken(nextWord.w);
    const nextIsLower = /^[a-z]/.test(nextWord.w.trim());
    if (
      (lastClausePunct || gapAfter < 0.9) &&
      nextIsLower &&
      CONTINUATION_NEXT_WORDS.has(nextNorm)
    ) {
      endScore -= 35;
      penalties.push(`end_continues_into_next_clause:${nextNorm}`);
    }
  }

  // Penalize ending on a transitional connector phrase like "as a result", "for example", etc.
  if (!lastTerminal && endIdx >= 1) {
    const tailWords = words
      .slice(Math.max(0, endIdx - 3), endIdx + 1)
      .map((w) => normalizeToken(w.w))
      .join(" ");
    for (const phrase of DANGLING_TRAILING_PHRASES) {
      if (tailWords.endsWith(phrase)) {
        endScore -= 45;
        penalties.push(`end_dangling_phrase:${phrase.replace(/\s+/g, "_")}`);
        break;
      }
    }
  }

  // Penalize ending on an unresolved setup teaser even if punctuated ("Here's why.", "Let me explain.")
  if (nextWord && endIdx >= 1) {
    const tailWords = words
      .slice(Math.max(0, endIdx - 2), endIdx + 1)
      .map((w) => normalizeToken(w.w))
      .join(" ");
    for (const phrase of UNRESOLVED_SETUP_END_PHRASES) {
      if (tailWords.endsWith(phrase)) {
        endScore -= 42;
        penalties.push(`end_unresolved_setup:${phrase.replace(/\s+/g, "_")}`);
        break;
      }
    }
  }

  return {
    score: startScore + endScore,
    startScore,
    endScore,
    penalties,
  };
}

export interface RefinedBoundaryResult {
  startIdx: number;
  endIdx: number;
  startSec: number;
  endSec: number;
  startMs: number;
  endMs: number;
  boundaryScore: number;
  penalties: string[];
}

export function refineClipBoundaries(
  words: WordToken[],
  rawStartIdx: number,
  rawEndIdx: number,
  options?: {
    searchRadiusWords?: number;
    minDurationSec?: number;
    leadPadSec?: number;
    tailPadSec?: number;
  },
): RefinedBoundaryResult {
  if (words.length === 0) {
    return {
      startIdx: 0,
      endIdx: 0,
      startSec: 0,
      endSec: 0.5,
      startMs: 0,
      endMs: 500,
      boundaryScore: 0,
      penalties: [],
    };
  }

  const clampedStart = Math.max(0, Math.min(words.length - 1, rawStartIdx));
  const clampedEnd = Math.max(clampedStart, Math.min(words.length - 1, rawEndIdx));
  const radius = options?.searchRadiusWords ?? 6;
  const minDurationSec = options?.minDurationSec ?? 1.5;

  const minS = Math.max(0, clampedStart - radius);
  const maxS = Math.min(words.length - 1, clampedStart + radius);
  const minE = Math.max(0, clampedEnd - radius);
  const maxE = Math.min(words.length - 1, clampedEnd + radius);

  let bestStart = clampedStart;
  let bestEnd = clampedEnd;
  let bestScore = Number.NEGATIVE_INFINITY;
  let bestPenalties: string[] = [];

  for (let s = minS; s <= maxS; s++) {
    for (let e = Math.max(s, minE); e <= maxE; e++) {
      const dur = words[e]!.e - words[s]!.s;
      if (dur < minDurationSec && e < words.length - 1) continue;

      const evalRes = scoreBoundaryCandidate(words, s, e);
      // Slight tie-breaker favoring proximity to original indices
      const distancePenalty = (Math.abs(s - clampedStart) + Math.abs(e - clampedEnd)) * 0.5;
      const netScore = evalRes.score - distancePenalty;

      if (netScore > bestScore) {
        bestScore = netScore;
        bestStart = s;
        bestEnd = e;
        bestPenalties = evalRes.penalties;
      }
    }
  }

  const leadPadSec = Math.max(0, options?.leadPadSec ?? 0);
  const tailPadSec = Math.max(0, options?.tailPadSec ?? 0);

  return {
    startIdx: bestStart,
    endIdx: bestEnd,
    ...computePaddedTimesFromIndices(words, bestStart, bestEnd, {
      leadPadSec,
      tailPadSec,
    }),
    boundaryScore: Number(bestScore.toFixed(2)),
    penalties: bestPenalties,
  };
}

/**
 * Computes clamped startSec/endSec from word indices without bleeding into
 * neighboring spoken words.
 */
export function computePaddedTimesFromIndices(
  words: WordToken[],
  startIdx: number,
  endIdx: number,
  options?: { leadPadSec?: number; tailPadSec?: number },
): { startSec: number; endSec: number; startMs: number; endMs: number } {
  if (words.length === 0) {
    return { startSec: 0, endSec: 0.5, startMs: 0, endMs: 500 };
  }
  const sIdx = Math.max(0, Math.min(words.length - 1, startIdx));
  const eIdx = Math.max(sIdx, Math.min(words.length - 1, endIdx));
  const leadPadSec = Math.max(0, options?.leadPadSec ?? 0);
  const tailPadSec = Math.max(0, options?.tailPadSec ?? 0);

  let rawStartSec = words[sIdx]!.s;
  if (leadPadSec > 0) {
    const prevWord = sIdx > 0 ? words[sIdx - 1]! : null;
    const minAllowedStart = prevWord
      ? Math.min(rawStartSec, Math.max(0, prevWord.e))
      : 0;
    rawStartSec = Math.max(minAllowedStart, rawStartSec - leadPadSec);
  }

  let rawEndSec = words[eIdx]!.e;
  if (tailPadSec > 0) {
    const nextWord = eIdx < words.length - 1 ? words[eIdx + 1]! : null;
    const maxAllowedEnd = nextWord
      ? Math.max(rawEndSec, nextWord.s - 0.025)
      : rawEndSec + tailPadSec;
    rawEndSec = Math.min(maxAllowedEnd, rawEndSec + tailPadSec);
  }

  const startSec = Number(Math.max(0, rawStartSec).toFixed(3));
  const endSec = Number(Math.max(startSec + 0.5, rawEndSec).toFixed(3));

  return {
    startSec,
    endSec,
    startMs: Math.round(startSec * 1000),
    endMs: Math.round(endSec * 1000),
  };
}

/**
 * If a word-index boundary still sits mid-sentence or mid-clause (missing period
 * or trailing connector like "as a result" / "If"), expands outward to the nearest
 * genuine sentence boundary or speech pause so ideas finish cleanly.
 */
export function expandToCompleteSentenceBounds(
  words: WordToken[],
  startIdx: number,
  endIdx: number,
  options?: { maxBackWords?: number; maxForwardWords?: number },
): { startIdx: number; endIdx: number } {
  if (words.length === 0) return { startIdx: 0, endIdx: 0 };

  let s = Math.max(0, Math.min(words.length - 1, startIdx));
  let e = Math.max(s, Math.min(words.length - 1, endIdx));
  const maxBack = options?.maxBackWords ?? 18;
  const maxFwd = options?.maxForwardWords ?? 40;

  const startCheck = scoreBoundaryCandidate(words, s, e);
  const hasStartIssue = startCheck.penalties.some(
    (p) =>
      p.startsWith("start_mid_sentence") ||
      p.startsWith("start_after_clause_punctuation") ||
      p.startsWith("start_mid_thought") ||
      p.startsWith("start_weak_connector:") ||
      p.startsWith("start_mid_clause_particle") ||
      p.startsWith("start_unbound_pronoun"),
  );

  if (hasStartIssue && s > 0) {
    // Prefer stepping backward up to maxBack words to capture full setup/context
    let foundCleanStart: number | null = null;
    for (let step = 1; step <= maxBack && s - step >= 0; step++) {
      const cand = s - step;
      const candEval = scoreBoundaryCandidate(words, cand, e);
      const prev = cand > 0 ? words[cand - 1]! : null;
      const gap = prev ? words[cand]!.s - prev.e : 1;
      const cleanBreak =
        !prev ||
        hasRealTerminalPunct(words, cand - 1) ||
        (!endsWithClausePunct(prev.w) && gap >= 0.45);
      const badOpen = candEval.penalties.some(
        (p) =>
          p.startsWith("start_mid_") ||
          p.startsWith("start_after_clause_punctuation") ||
          p.startsWith("start_unbound_pronoun") ||
          p.startsWith("start_weak_connector"),
      );
      if (cleanBreak && !badOpen) {
        foundCleanStart = cand;
        break;
      }
    }
    if (foundCleanStart !== null) {
      s = foundCleanStart;
    } else {
      // Continuous unpunctuated speech fallback: no acoustic gap or period
      // exists, so step back to the nearest plausible sentence/clause opener
      // to recover the setup context the opening phrase depends on.
      for (let step = 1; step <= maxBack && s - step >= 0; step++) {
        const cand = s - step;
        if (!isPlausibleSentenceStart(words, cand)) continue;
        let openerIdx = cand;
        if (CONNECTOR_SENTENCE_OPENERS.has(normalizeToken(words[cand]!.w))) {
          while (
            openerIdx - 1 >= 0 &&
            s - (openerIdx - 1) <= maxBack &&
            CONNECTOR_SENTENCE_OPENERS.has(
              normalizeToken(words[openerIdx - 1]!.w),
            )
          ) {
            openerIdx -= 1;
          }
        }
        s = openerIdx;
        break;
      }
    }
  }

  const endCheck = scoreBoundaryCandidate(words, s, e);
  const localPunctAtEnd = hasLocalTerminalPunct(words, e);
  const lastWordAtEnd = words[e]!;
  const nextWordAtEnd = e < words.length - 1 ? words[e + 1]! : null;
  const unpunctuatedBeforeLowerNext =
    localPunctAtEnd &&
    !hasRealTerminalPunct(words, e) &&
    Boolean(nextWordAtEnd && startsWithLowercase(nextWordAtEnd.w));

  const hasEndIssue =
    unpunctuatedBeforeLowerNext ||
    endCheck.penalties.some(
      (p) =>
        p.startsWith("end_before_thought_finished") ||
        p.startsWith("end_on_clause_punctuation") ||
        p.startsWith("end_dangling_") ||
        p.startsWith("end_unresolved_setup") ||
        p.startsWith("end_continues_into_next_clause"),
    );

  if (hasEndIssue && e < words.length - 1) {
    // Prefer scanning forward up to maxFwd words so the speaker finishes their sentence/idea
    // before any transition. When punctuation exists, strongly prefer a real terminal mark (. ! ?).
    let foundTerminalEnd: number | null = null;
    let foundPauseEnd: number | null = null;
    for (let step = 1; step <= maxFwd && e + step < words.length; step++) {
      const cand = e + step;
      const candEval = scoreBoundaryCandidate(words, s, cand);
      const last = words[cand]!;
      const next = cand < words.length - 1 ? words[cand + 1]! : null;
      const gap = next ? next.s - last.e : 0;
      const badClose = candEval.penalties.some(
        (p) =>
          p.startsWith("end_dangling_") ||
          p.startsWith("end_on_clause_punctuation") ||
          p.startsWith("end_unresolved_setup") ||
          p.startsWith("end_continues_into_next_clause") ||
          p.startsWith("end_before_thought_finished"),
      );
      if (badClose) continue;

      if (hasRealTerminalPunct(words, cand)) {
        foundTerminalEnd = cand;
        break;
      }
      if (
        foundPauseEnd === null &&
        !endsWithClausePunct(last.w) &&
        gap >= 0.45 &&
        (!localPunctAtEnd || !next || !startsWithLowercase(next.w))
      ) {
        foundPauseEnd = cand;
        if (!localPunctAtEnd) break;
      }
    }
    const foundCleanEnd = foundTerminalEnd ?? foundPauseEnd;
    if (foundCleanEnd !== null) {
      e = foundCleanEnd;
    } else {
      // Continuous unpunctuated speech fallback: finish the clause before the
      // next plausible sentence opener so the point isn't left hanging.
      for (let step = 1; step <= maxFwd && e + step < words.length; step++) {
        const cand = e + step;
        const nextIdx = cand + 1;
        if (nextIdx >= words.length) break;
        const candEval = scoreBoundaryCandidate(words, s, cand);
        const badClose = candEval.penalties.some(
          (p) =>
            p.startsWith("end_dangling_") ||
            p.startsWith("end_on_clause_punctuation") ||
            p.startsWith("end_unresolved_setup") ||
            p.startsWith("end_continues_into_next_clause"),
        );
        if (badClose) continue;
        if (isPlausibleSentenceStart(words, nextIdx, { allowDeterminer: true })) {
          e = cand;
          break;
        }
      }
    }
  }

  return { startIdx: s, endIdx: e };
}

/**
 * Locates a short verbatim phrase (e.g. 3–7 words from the LLM) inside `words[]`
 * near `anchorSec` so clip boundaries snap to the exact spoken word even when
 * the transcript lacks punctuation or spans arbitrary line breaks.
 */
export function locatePhraseInWords(
  words: WordToken[],
  phrase: string | undefined | null,
  anchorSec: number,
  mode: "start" | "end",
  searchWindowSec = 30,
): number | null {
  if (!phrase || words.length === 0) return null;
  const tokens = phrase
    .split(/\s+/)
    .map((t) => normalizeToken(t))
    .filter(Boolean);
  if (tokens.length < 2) return null;

  const len = tokens.length;
  let bestIdx: number | null = null;
  let bestScore = -1;
  let bestDist = Number.POSITIVE_INFINITY;

  for (let i = 0; i <= words.length - len; i++) {
    const candIdx = mode === "start" ? i : i + len - 1;
    const candTime = mode === "start" ? words[candIdx]!.s : words[candIdx]!.e;
    const dist = Math.abs(candTime - anchorSec);
    if (dist > searchWindowSec) continue;

    let matches = 0;
    for (let j = 0; j < len; j++) {
      if (normalizeToken(words[i + j]!.w) === tokens[j]) {
        matches += 1;
      }
    }
    const ratio = matches / len;
    if (ratio < 0.75) continue;

    if (
      ratio > bestScore ||
      (ratio === bestScore && dist < bestDist)
    ) {
      bestScore = ratio;
      bestDist = dist;
      bestIdx = candIdx;
    }
  }

  return bestIdx;
}

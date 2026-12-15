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

function normalizeToken(raw: string): string {
  return raw.replace(/^[^a-zA-Z0-9']+|[^a-zA-Z0-9']+$/g, "").toLowerCase();
}

function endsWithTerminalPunct(raw: string): boolean {
  return /[.!?]["')\]]*$/.test(raw.trim());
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
    const prevTerminal = endsWithTerminalPunct(prevWord.w);
    if (prevTerminal) {
      startScore += 30;
    } else if (gapBefore >= 0.45) {
      startScore += 22;
    } else if (gapBefore >= 0.28) {
      startScore += 10;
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
  const lastTerminal = endsWithTerminalPunct(lastWord.w);

  if (lastTerminal) {
    endScore += 35;
  } else if (nextWord) {
    const gapAfter = nextWord.s - lastWord.e;
    if (gapAfter >= 0.48) {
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

  let rawStartSec = words[bestStart]!.s;
  if (leadPadSec > 0) {
    const prevWord = bestStart > 0 ? words[bestStart - 1]! : null;
    const minAllowedStart = prevWord
      ? Math.min(rawStartSec, prevWord.e + 0.02)
      : 0;
    rawStartSec = Math.max(minAllowedStart, rawStartSec - leadPadSec);
  }

  let rawEndSec = words[bestEnd]!.e;
  if (tailPadSec > 0) {
    const nextWord = bestEnd < words.length - 1 ? words[bestEnd + 1]! : null;
    const maxAllowedEnd = nextWord
      ? Math.max(rawEndSec, nextWord.s - 0.04)
      : rawEndSec + tailPadSec;
    rawEndSec = Math.min(maxAllowedEnd, rawEndSec + tailPadSec);
  }

  const startSec = Number(Math.max(0, rawStartSec).toFixed(3));
  const endSec = Number(Math.max(startSec + 0.5, rawEndSec).toFixed(3));

  return {
    startIdx: bestStart,
    endIdx: bestEnd,
    startSec,
    endSec,
    startMs: Math.round(startSec * 1000),
    endMs: Math.round(endSec * 1000),
    boundaryScore: Number(bestScore.toFixed(2)),
    penalties: bestPenalties,
  };
}

import type { TargetPlatform } from "./platforms.js";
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
}

export type JudgeVerdict = "keep" | "fix" | "reject";

export interface JudgedCandidate extends ExtractedCandidate {
  verdict: JudgeVerdict;
  hook: number;
  standalone: number;
  payoff: number;
  relevance: number;
  bestPlatform: TargetPlatform;
  judgeReason: string;
  editorialScore: number;
}

const MIN_TAIL_PAD_SEC = 0.22;
const HEAD_PAD_SEC = 0.08;

/**
 * Formats a 0-based index into a fixed-width sentence ID like "S0001".
 */
export function formatSentenceId(index: number): string {
  return `S${String(index + 1).padStart(4, "0")}`;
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

    const shouldBreak =
      isSegmentGranularity ||
      speakerChanged ||
      endsSentence ||
      pauseGap >= 0.7 ||
      (pauseGap >= 0.5 && len >= 12) ||
      (hasClausePunct && len >= 32) ||
      len >= 42;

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

/**
 * Resolves model-returned sentence IDs strictly from code-side timestamps.
 * Rejects unknown IDs, reversed ranges, and durations outside [minSec, maxSec].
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
  },
): {
  startWordIdx: number;
  endWordIdx: number;
  startSec: number;
  endSec: number;
  text: string;
} | null {
  const normStart = startId.trim().toUpperCase();
  const normEnd = endId.trim().toUpperCase();
  if (opts?.allowedIds && (!opts.allowedIds.has(normStart) || !opts.allowedIds.has(normEnd))) {
    return null;
  }

  const startSent = sentenceMap.get(normStart);
  const endSent = sentenceMap.get(normEnd);
  if (!startSent || !endSent) return null;
  if (endSent.index < startSent.index) return null;

  const startWordIdx = startSent.startWordIdx;
  const endWordIdx = endSent.endWordIdx;
  const firstWord = words[startWordIdx];
  const lastWord = words[endWordIdx];
  if (!firstWord || !lastWord) return null;

  const prevWord = startWordIdx > 0 ? words[startWordIdx - 1] : undefined;
  const nextWord = endWordIdx + 1 < words.length ? words[endWordIdx + 1] : undefined;

  const maxSource =
    opts?.sourceDurationSec && opts.sourceDurationSec > 0
      ? opts.sourceDurationSec
      : lastWord.e + MIN_TAIL_PAD_SEC;

  const minHeadStart = prevWord ? Math.max(0, prevWord.e + 0.02) : 0;
  const startSec = Number(
    Math.max(minHeadStart, firstWord.s - HEAD_PAD_SEC).toFixed(3),
  );

  const rawEnd = Math.min(maxSource, lastWord.e + MIN_TAIL_PAD_SEC);
  const clampedEnd = nextWord ? Math.min(rawEnd, nextWord.s - 0.02) : rawEnd;
  const endSec = Number(Math.max(lastWord.e, clampedEnd).toFixed(3));

  const dur = endSec - startSec;
  const minSec = opts?.minSec ?? 12;
  const maxSec = opts?.maxSec ?? 140;
  if (!Number.isFinite(dur) || dur < minSec || dur > maxSec) {
    return null;
  }

  const text = words
    .slice(startWordIdx, endWordIdx + 1)
    .map((w) => w.w.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

  return { startWordIdx, endWordIdx, startSec, endSec, text };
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
  const union = Math.max(a.endSec, b.endSec) - Math.min(a.startSec, b.startSec);
  const minDur = Math.min(a.endSec - a.startSec, b.endSec - b.startSec);
  const iou = union > 0 ? inter / union : 0;
  const containment = minDur > 0 ? inter / minDur : 0;
  return iou > 0.5 || containment >= 0.78;
}

/**
 * Selects passing candidates for the `auto` lens with no minimum count:
 * 1) Keeps ONLY candidates with verdict !== "reject" (returns [] if none pass).
 * 2) Removes post-judge overlapping duplicates (keeping the higher-scoring one).
 * 3) Favours variety: picks the top non-overlapping clip from each distinct
 *    category first, then fills remaining slots prioritizing least-represented
 *    categories while breaking ties by editorial score, payoff, and start time.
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
        b.editorialScore - a.editorialScore ||
        b.payoff - a.payoff ||
        a.startSec - b.startSec,
    );

  if (passing.length === 0) return [];

  const selected: JudgedCandidate[] = [];
  const selectedIds = new Set<string>();
  const categoryCounts = new Map<string, number>();

  const catKey = (c: JudgedCandidate) => c.category ?? "uncategorized";
  const canPick = (c: JudgedCandidate) =>
    !selectedIds.has(c.id) && !selected.some((s) => candidatesOverlap(s, c));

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
    const best = passing.find((c) => catKey(c) === key && canPick(c));
    if (!best) continue;
    selected.push(best);
    selectedIds.add(best.id);
    categoryCounts.set(key, (categoryCounts.get(key) ?? 0) + 1);
  }

  // Pass 2: fill remaining slots favouring least-represented categories first
  while (selected.length < maxTotal) {
    const remaining = passing.filter(canPick);
    if (remaining.length === 0) break;

    remaining.sort((a, b) => {
      const ca = categoryCounts.get(catKey(a)) ?? 0;
      const cb = categoryCounts.get(catKey(b)) ?? 0;
      return (
        ca - cb ||
        b.editorialScore - a.editorialScore ||
        b.payoff - a.payoff ||
        a.startSec - b.startSec
      );
    });

    const pick = remaining[0]!;
    const key = catKey(pick);
    selected.push(pick);
    selectedIds.add(pick.id);
    categoryCounts.set(key, (categoryCounts.get(key) ?? 0) + 1);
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
        b.editorialScore - a.editorialScore ||
        b.payoff - a.payoff ||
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

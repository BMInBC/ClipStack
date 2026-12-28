import type { ClipViralityScore } from "./timeline.js";

export const TARGET_PLATFORMS = [
  "youtube_shorts",
  "tiktok",
  "instagram_reels",
] as const;

export type TargetPlatform = (typeof TARGET_PLATFORMS)[number];

/**
 * Unified maximum clip duration across extraction, repair, judge fixes, and
 * platform fit checks. Official limits:
 * - YouTube Shorts: up to 180s (3 min) for vertical/square
 * - TikTok: 180s+ (3 min sweet-spot cap)
 * - Instagram Reels: up to 180s (3 min) for non-follower discovery
 */
export const UNIFIED_MAX_CLIP_SEC = 180;

export interface PlatformConfig {
  id: TargetPlatform;
  label: string;
  shortLabel: string;
  maxDurationSec: number;
  idealMinSec: number;
  idealMaxSec: number;
  summary: string;
  titleLabel: string;
  captionLabel: string;
}

export const PLATFORM_CONFIGS: Record<TargetPlatform, PlatformConfig> = {
  youtube_shorts: {
    id: "youtube_shorts",
    label: "YouTube Shorts",
    shortLabel: "Shorts",
    maxDurationSec: UNIFIED_MAX_CLIP_SEC,
    idealMinSec: 25,
    idealMaxSec: 120,
    summary: "Searchable insights, tutorials, and complete takeaways up to 3 minutes.",
    titleLabel: "Shorts Title",
    captionLabel: "Description",
  },
  tiktok: {
    id: "tiktok",
    label: "TikTok",
    shortLabel: "TikTok",
    maxDurationSec: UNIFIED_MAX_CLIP_SEC,
    idealMinSec: 15,
    idealMaxSec: 90,
    summary: "Fast-paced hooks, contrarian takes, conversational energy, and remixes.",
    titleLabel: "Hook Line",
    captionLabel: "Caption",
  },
  instagram_reels: {
    id: "instagram_reels",
    label: "Instagram Reels",
    shortLabel: "Reels",
    maxDurationSec: UNIFIED_MAX_CLIP_SEC,
    idealMinSec: 20,
    idealMaxSec: 120,
    summary: "Saveable frameworks, relatable advice, and share-worthy storytelling up to 3 minutes.",
    titleLabel: "Cover Headline",
    captionLabel: "Caption",
  },
};

export interface ClipPlatformFit {
  best_platform: TargetPlatform;
  scores: Record<TargetPlatform, number>;
  reason: string;
}

export interface PlatformPackagingVariant {
  platform: TargetPlatform;
  title: string;
  caption: string;
  cta?: string;
  hashtags: string[];
  updated_at: string;
}

export function isTargetPlatform(value: unknown): value is TargetPlatform {
  return (
    value === "youtube_shorts" ||
    value === "tiktok" ||
    value === "instagram_reels"
  );
}

function clampScore(v: number): number {
  if (!Number.isFinite(v)) return 70;
  return Math.round(Math.min(99, Math.max(25, v)));
}

const SHORTS_KEYWORDS =
  /\b(how to|step|steps|tutorial|guide|why|explained|lesson|tip|tips|secret|strategy|mistake|mistakes|learn|build|make|system|framework)\b/i;
const TIKTOK_KEYWORDS =
  /\b(unpopular|contrarian|nobody|stop|truth|hot take|crazy|insane|myth|lie|wrong|pov|wait|actually|honestly|rant|hack|secret)\b/i;
const REELS_KEYWORDS =
  /\b(mindset|habit|habits|life|relationship|advice|share|save|remember|growth|routine|daily|discipline|consistency|career|wealth|health|peace)\b/i;

function pickBestPlatform(
  scores: Record<TargetPlatform, number>,
  preferred?: TargetPlatform,
): TargetPlatform {
  let best: TargetPlatform = preferred ?? "youtube_shorts";
  let bestVal = scores[best];
  for (const p of TARGET_PLATFORMS) {
    if (scores[p] > bestVal) {
      best = p;
      bestVal = scores[p];
    }
  }
  return best;
}

function buildFallbackReason(
  best: TargetPlatform,
  durationSec: number,
  segmentCount: number,
): string {
  const dur = Math.round(durationSec);
  if (best === "tiktok") {
    return segmentCount > 1
      ? `Fast-paced ${segmentCount}-cut remix (${dur}s) built for quick TikTok retention.`
      : `Punchy ${dur}s hook and conversational pacing fit TikTok feeds well.`;
  }
  if (best === "instagram_reels") {
    return `Saveable, share-friendly ${dur}s takeaway suited for Instagram Reels.`;
  }
  return dur <= UNIFIED_MAX_CLIP_SEC
    ? `Clear, self-contained ${dur}s insight fits YouTube Shorts' searchable format.`
    : `Structured takeaway exceeds YouTube Shorts' 3-minute limit (trim slightly to post as a Short).`;
}

export function computePlatformFit(input: {
  durationSec: number;
  segmentCount?: number;
  title?: string;
  hookReason?: string;
  transcriptText?: string;
  score?: ClipViralityScore | null;
  raw?: Partial<ClipPlatformFit> | null;
}): ClipPlatformFit {
  const durationSec = Math.max(1, Number.isFinite(input.durationSec) ? input.durationSec : 30);
  const segmentCount = Math.max(1, input.segmentCount ?? 1);
  const combinedText = `${input.title ?? ""} ${input.hookReason ?? ""} ${input.transcriptText ?? ""}`;

  // Base heuristic scores (0-100) from duration, pacing, virality subscores, and content cues
  const hasNumericScore =
    input.score != null &&
    typeof input.score.value === "number" &&
    Number.isFinite(input.score.value) &&
    input.score.judge_source !== "default_fallback";
  const baseVal = hasNumericScore
    ? Math.min(88, Math.max(62, input.score!.value!))
    : 76;
  const hookBoost =
    hasNumericScore && typeof input.score!.hook === "number"
      ? (input.score!.hook - 7.5) * 3
      : 0;
  const completeBoost =
    hasNumericScore && typeof input.score!.completeness === "number"
      ? (input.score!.completeness - 7.5) * 3
      : 0;
  const payoffBoost =
    hasNumericScore && typeof input.score!.payoff === "number"
      ? (input.score!.payoff - 7.5) * 3
      : 0;

  let shorts = baseVal + completeBoost * 1.1 + payoffBoost * 0.6;
  let tiktok = baseVal + hookBoost * 1.3 + (segmentCount > 1 ? 6 : 0);
  let reels = baseVal + payoffBoost * 1.0 + completeBoost * 0.5;

  // Duration fitness adjustments — aligned with official 3-minute platform limits
  // so complete ideas are never unfairly penalized just for passing 60s or 90s.
  if (durationSec >= 22 && durationSec <= 90) {
    shorts += 6;
  } else if (durationSec > 180) {
    shorts -= 18;
  } else if (durationSec < 15) {
    shorts -= 4;
  }

  if (durationSec >= 12 && durationSec <= 60) {
    tiktok += 6;
  } else if (durationSec > 180) {
    tiktok -= 12;
  }

  if (durationSec >= 20 && durationSec <= 90) {
    reels += 5;
  } else if (durationSec > 180) {
    reels -= 15;
  }

  // Content signal nudges
  if (SHORTS_KEYWORDS.test(combinedText)) shorts += 5;
  if (TIKTOK_KEYWORDS.test(combinedText)) tiktok += 6;
  if (REELS_KEYWORDS.test(combinedText)) reels += 5;

  const heuristicScores: Record<TargetPlatform, number> = {
    youtube_shorts: clampScore(shorts),
    tiktok: clampScore(tiktok),
    instagram_reels: clampScore(reels),
  };

  // Blend with LLM-provided platform_fit when present
  const raw = input.raw;
  if (raw && raw.scores) {
    const blended: Record<TargetPlatform, number> = {
      youtube_shorts: clampScore(
        (Number.isFinite(raw.scores.youtube_shorts)
          ? raw.scores.youtube_shorts
          : heuristicScores.youtube_shorts) *
          0.75 +
          heuristicScores.youtube_shorts * 0.25,
      ),
      tiktok: clampScore(
        (Number.isFinite(raw.scores.tiktok)
          ? raw.scores.tiktok
          : heuristicScores.tiktok) *
          0.75 +
          heuristicScores.tiktok * 0.25,
      ),
      instagram_reels: clampScore(
        (Number.isFinite(raw.scores.instagram_reels)
          ? raw.scores.instagram_reels
          : heuristicScores.instagram_reels) *
          0.75 +
          heuristicScores.instagram_reels * 0.25,
      ),
    };

    // Guardrail: only penalize Shorts when over the official 3-minute limit
    if (durationSec > UNIFIED_MAX_CLIP_SEC) {
      blended.youtube_shorts = clampScore(Math.min(blended.youtube_shorts, 72));
    }

    const best = pickBestPlatform(
      blended,
      isTargetPlatform(raw.best_platform) ? raw.best_platform : undefined,
    );
    const reason =
      typeof raw.reason === "string" && raw.reason.trim().length > 0
        ? raw.reason.trim().slice(0, 240)
        : buildFallbackReason(best, durationSec, segmentCount);

    return {
      best_platform: best,
      scores: blended,
      reason,
    };
  }

  if (raw && isTargetPlatform(raw.best_platform)) {
    const reason =
      typeof raw.reason === "string" && raw.reason.trim().length > 0
        ? raw.reason.trim().slice(0, 240)
        : buildFallbackReason(raw.best_platform, durationSec, segmentCount);
    return {
      best_platform: raw.best_platform,
      scores: heuristicScores,
      reason,
    };
  }

  const best = pickBestPlatform(heuristicScores);
  return {
    best_platform: best,
    scores: heuristicScores,
    reason: buildFallbackReason(best, durationSec, segmentCount),
  };
}

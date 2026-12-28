import assert from "node:assert/strict";
import test from "node:test";
import {
  computePlatformFit,
  normalizeClipEditData,
  PLATFORM_CONFIGS,
  TARGET_PLATFORMS,
} from "../src/index.js";

test("computePlatformFit favors YouTube Shorts for concise tutorial insights under 60s", () => {
  const fit = computePlatformFit({
    durationSec: 42,
    segmentCount: 1,
    title: "How to Build a Daily Learning System",
    hookReason: "Step-by-step tutorial explaining why consistency compounds.",
    score: {
      value: 84,
      hook: 8.0,
      completeness: 9.0,
      payoff: 8.3,
      reason: "Complete structured walkthrough.",
    },
  });

  assert.equal(fit.best_platform, "youtube_shorts");
  assert.ok(fit.scores.youtube_shorts >= fit.scores.tiktok);
  assert.ok(fit.reason.length > 0);
});

test("computePlatformFit favors TikTok for fast multi-cut contrarian remixes", () => {
  const fit = computePlatformFit({
    durationSec: 32,
    segmentCount: 3,
    title: "Unpopular Truth Nobody Tells Founders",
    hookReason: "Fast hot take debunking a common myth in 3 punchy cuts.",
    score: {
      value: 86,
      hook: 9.4,
      completeness: 8.0,
      payoff: 8.4,
      reason: "High-energy contrarian hook.",
    },
  });

  assert.equal(fit.best_platform, "tiktok");
  assert.ok(fit.scores.tiktok >= fit.scores.youtube_shorts);
});

test("computePlatformFit allows YouTube Shorts up to 180s and only penalizes beyond 180s", () => {
  const withinShorts = computePlatformFit({
    durationSec: 78,
    segmentCount: 1,
    title: "Deep Mindset Framework for Daily Growth",
    hookReason: "Relatable advice worth saving and sharing.",
    raw: {
      best_platform: "youtube_shorts",
      scores: {
        youtube_shorts: 92,
        tiktok: 84,
        instagram_reels: 88,
      },
      reason: "Strong structured breakdown.",
    },
  });
  assert.ok(
    withinShorts.scores.youtube_shorts > 72,
    `Expected Shorts score > 72 for 78s clip under 3-min limit, got ${withinShorts.scores.youtube_shorts}`,
  );

  const overShorts = computePlatformFit({
    durationSec: 195,
    segmentCount: 1,
    title: "Deep Mindset Framework for Daily Growth",
    hookReason: "Relatable advice worth saving and sharing.",
    raw: {
      best_platform: "youtube_shorts",
      scores: {
        youtube_shorts: 92,
        tiktok: 84,
        instagram_reels: 88,
      },
      reason: "Strong structured breakdown.",
    },
  });
  assert.ok(
    overShorts.scores.youtube_shorts <= 72,
    `Expected Shorts score <= 72 for 195s clip over 3-min limit, got ${overShorts.scores.youtube_shorts}`,
  );
});

test("computePlatformFit honors Judge best_platform and reason when scores are omitted", () => {
  const fit = computePlatformFit({
    durationSec: 45,
    segmentCount: 1,
    title: "Quiet Lesson",
    hookReason: "Reflective takeaway.",
    raw: {
      best_platform: "instagram_reels",
      reason: "Saveable story arc built for Instagram Reels shares.",
    },
  });

  assert.equal(fit.best_platform, "instagram_reels");
  assert.equal(
    fit.reason,
    "Saveable story arc built for Instagram Reels shares.",
  );
  // Heuristic fallback scores still populate the backward-compatible shape
  assert.ok(fit.scores.instagram_reels >= 25 && fit.scores.instagram_reels <= 99);
});

test("normalizeClipEditData preserves platform_fit and by_platform packaging", () => {
  const fit = computePlatformFit({
    durationSec: 38,
    segmentCount: 1,
    title: "Quick Tip",
  });

  const normalized = normalizeClipEditData({
    raw: {
      platform_fit: fit,
      packaging: {
        title: "Quick Tip",
        description: "Short description",
        hashtags: ["#shorts"],
        platform: "youtube_shorts",
        by_platform: {
          youtube_shorts: {
            platform: "youtube_shorts",
            title: "Quick Tip",
            caption: "Short description",
            cta: "Subscribe for more",
            hashtags: ["#shorts"],
            updated_at: "2026-12-22T00:00:00.000Z",
          },
        },
        regenerations_used: 1,
        updated_at: "2026-12-22T00:00:00.000Z",
      },
    },
    startSec: 10,
    endSec: 48,
  });

  assert.deepEqual(normalized.platform_fit, fit);
  assert.equal(
    normalized.packaging?.by_platform?.youtube_shorts?.cta,
    "Subscribe for more",
  );
  for (const p of TARGET_PLATFORMS) {
    assert.ok(PLATFORM_CONFIGS[p].label.length > 0);
  }
});

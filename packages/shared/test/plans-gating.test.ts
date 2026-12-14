import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  calculateVideoCredits,
  canUseAspectRatio,
  canUseExportResolution,
  evaluateCreditCheck,
  evaluateDailyExportCap,
  evaluateSeatCap,
  EXTRA_SEAT_CONFIG,
  getCurrentPeriodKey,
  getEffectiveMonthlyCredits,
  getEffectiveSeatCap,
  getPlanConfig,
  getResolutionDimensions,
  hasPlanFeature,
  isAdminEmail,
  PLAN_CONFIG,
  type PlanFeatureKey,
  resolveEffectivePlanTier,
} from "../src/plans.js";

describe("Single-source Plan Config (Free | Starter | Pro)", () => {
  it("defines exact credits, seats, max resolutions, prices, and zero watermarks", () => {
    assert.equal(PLAN_CONFIG.free.monthlyCredits, 30);
    assert.equal(PLAN_CONFIG.free.baseSeats, 1);
    assert.equal(PLAN_CONFIG.free.maxExportResolution, "720p");
    assert.equal(PLAN_CONFIG.free.mediaRetentionDays, 30);
    assert.equal(PLAN_CONFIG.free.watermark, false);

    assert.equal(PLAN_CONFIG.starter.monthlyCredits, 300);
    assert.equal(PLAN_CONFIG.starter.baseSeats, 2);
    assert.equal(PLAN_CONFIG.starter.maxExportResolution, "1080p");
    assert.equal(PLAN_CONFIG.starter.priceUsd, 12);
    assert.equal(PLAN_CONFIG.starter.watermark, false);

    assert.equal(PLAN_CONFIG.pro.monthlyCredits, 600);
    assert.equal(PLAN_CONFIG.pro.baseSeats, 5);
    assert.equal(PLAN_CONFIG.pro.maxExportResolution, "4k");
    assert.equal(PLAN_CONFIG.pro.priceUsd, 24);
    assert.equal(PLAN_CONFIG.pro.watermark, false);

    assert.equal(EXTRA_SEAT_CONFIG.seats, 1);
    assert.equal(EXTRA_SEAT_CONFIG.monthlyCredits, 150);
    assert.equal(EXTRA_SEAT_CONFIG.priceUsd, 6);
  });

  it("computes effective seats and shared pool credits with extra seats", () => {
    assert.equal(getEffectiveSeatCap("starter", 0), 2);
    assert.equal(getEffectiveSeatCap("starter", 2), 4);
    assert.equal(getEffectiveMonthlyCredits("starter", 0), 300);
    assert.equal(getEffectiveMonthlyCredits("starter", 2), 600);

    assert.equal(getEffectiveSeatCap("pro", 3), 8);
    assert.equal(getEffectiveMonthlyCredits("pro", 3), 1050);
  });
});

describe("Credits & Balance Checks Before Analysis", () => {
  it("charges 1 credit per minute rounded up, configurable per unit", () => {
    assert.equal(calculateVideoCredits(1), 1);
    assert.equal(calculateVideoCredits(60), 1);
    assert.equal(calculateVideoCredits(61), 2);
    assert.equal(calculateVideoCredits(1980), 33);
    // Configurable unit: 30s per credit
    assert.equal(calculateVideoCredits(61, 30), 3);
  });

  it("allows analysis when balance is sufficient and rejects cleanly before analysis when insufficient", () => {
    const ok = evaluateCreditCheck({
      planTier: "free",
      usedCreditsInPeriod: 20,
      requiredCredits: 10,
      alreadyCharged: false,
    });
    assert.equal(ok.allowed, true);
    assert.equal(ok.chargeAmount, 10);
    assert.equal(ok.remainingCredits, 0);

    const rejected = evaluateCreditCheck({
      planTier: "free",
      usedCreditsInPeriod: 25,
      requiredCredits: 10,
      alreadyCharged: false,
    });
    assert.equal(rejected.allowed, false);
    assert.equal(rejected.chargeAmount, 0);
    assert.match(rejected.reason ?? "", /Insufficient monthly credits/i);
  });

  it("resets credits monthly by period key with no rollover", () => {
    const jan = getCurrentPeriodKey(new Date("2026-01-31T23:59:59Z"));
    const feb = getCurrentPeriodKey(new Date("2026-02-01T00:00:00Z"));
    assert.equal(jan, "2026-01");
    assert.equal(feb, "2026-02");
    assert.notEqual(jan, feb);
  });

  it("enforces optional per-member monthly cap within a team shared pool", () => {
    const blockedByMemberCap = evaluateCreditCheck({
      planTier: "pro",
      usedCreditsInPeriod: 100, // plenty left in 600 pool
      requiredCredits: 20,
      alreadyCharged: false,
      memberMonthlyCap: 50,
      memberUsedInPeriod: 40,
    });
    assert.equal(blockedByMemberCap.allowed, false);
    assert.match(blockedByMemberCap.reason ?? "", /Per-member monthly credit cap/i);

    const allowedWithinMemberCap = evaluateCreditCheck({
      planTier: "pro",
      usedCreditsInPeriod: 100,
      requiredCredits: 10,
      alreadyCharged: false,
      memberMonthlyCap: 50,
      memberUsedInPeriod: 40,
    });
    assert.equal(allowedWithinMemberCap.allowed, true);
    assert.equal(allowedWithinMemberCap.chargeAmount, 10);
  });

  it("charges 0 credits for re-edits, re-analysis, or re-exports of the same project", () => {
    const reExport = evaluateCreditCheck({
      planTier: "free",
      usedCreditsInPeriod: 30, // even when monthly balance is exhausted
      requiredCredits: 15,
      alreadyCharged: true,
    });
    assert.equal(reExport.allowed, true);
    assert.equal(reExport.chargeAmount, 0);
  });
});

describe("Seat Cap Enforcement Per Plan", () => {
  it("enforces base seat limits and extra-seat expansion cleanly", () => {
    assert.equal(
      evaluateSeatCap({ planTier: "free", currentSeatsUsed: 0 }).allowed,
      true,
    );
    assert.equal(
      evaluateSeatCap({ planTier: "free", currentSeatsUsed: 1 }).allowed,
      false,
    );

    assert.equal(
      evaluateSeatCap({ planTier: "starter", currentSeatsUsed: 1 }).allowed,
      true,
    );
    assert.equal(
      evaluateSeatCap({ planTier: "starter", currentSeatsUsed: 2 }).allowed,
      false,
    );
    assert.equal(
      evaluateSeatCap({ planTier: "starter", extraSeats: 1, currentSeatsUsed: 2 }).allowed,
      true,
    );

    assert.equal(
      evaluateSeatCap({ planTier: "pro", currentSeatsUsed: 4 }).allowed,
      true,
    );
    assert.equal(
      evaluateSeatCap({ planTier: "pro", currentSeatsUsed: 5 }).allowed,
      false,
    );
  });
});

describe("Export Resolution & Daily Fair-Use Cap Gating", () => {
  it("gates 720p, 1080p, and 4K by plan", () => {
    assert.equal(canUseExportResolution("free", "720p"), true);
    assert.equal(canUseExportResolution("free", "1080p"), false);
    assert.equal(canUseExportResolution("free", "4k"), false);

    assert.equal(canUseExportResolution("starter", "720p"), true);
    assert.equal(canUseExportResolution("starter", "1080p"), true);
    assert.equal(canUseExportResolution("starter", "4k"), false);

    assert.equal(canUseExportResolution("pro", "720p"), true);
    assert.equal(canUseExportResolution("pro", "1080p"), true);
    assert.equal(canUseExportResolution("pro", "4k"), true);

    assert.deepEqual(getResolutionDimensions("9:16", "720p"), { width: 720, height: 1280 });
    assert.deepEqual(getResolutionDimensions("1:1", "1080p"), { width: 1080, height: 1080 });
    assert.deepEqual(getResolutionDimensions("16:9", "4k"), { width: 3840, height: 2160 });
  });

  it("enforces daily fair-use export caps including 4K re-exports", () => {
    const allowed4k = evaluateDailyExportCap({
      planTier: "pro",
      resolution: "4k",
      exportsTodayTotal: 5,
      exportsToday4k: 2,
      maxDailyTotal: 30,
      maxDaily4k: 10,
    });
    assert.equal(allowed4k.allowed, true);

    const capped4k = evaluateDailyExportCap({
      planTier: "pro",
      resolution: "4k",
      exportsTodayTotal: 10,
      exportsToday4k: 10,
      maxDailyTotal: 30,
      maxDaily4k: 10,
    });
    assert.equal(capped4k.allowed, false);
    assert.match(capped4k.reason ?? "", /Daily 4K export fair-use limit/i);

    const cappedTotal = evaluateDailyExportCap({
      planTier: "starter",
      resolution: "1080p",
      exportsTodayTotal: 30,
      exportsToday4k: 0,
      maxDailyTotal: 30,
      maxDaily4k: 10,
    });
    assert.equal(cappedTotal.allowed, false);
    assert.match(cappedTotal.reason ?? "", /Daily export fair-use limit/i);
  });
});

describe("Feature Gating Matrix (Free vs Starter vs Pro)", () => {
  const starterAndProFeatures: PlanFeatureKey[] = [
    "commercial_use",
    "export_1080p",
    "virality_score",
    "packaging_tool",
    "team_workspace",
    "brand_kits",
    "extra_aspect_ratios",
  ];

  it("gates all Starter/Pro features away from Free and unlocks them on Starter and Pro", () => {
    for (const feature of starterAndProFeatures) {
      assert.equal(hasPlanFeature("free", feature), false, `Free should lock ${feature}`);
      assert.equal(hasPlanFeature("starter", feature), true, `Starter should unlock ${feature}`);
      assert.equal(hasPlanFeature("pro", feature), true, `Pro should unlock ${feature}`);
    }

    assert.equal(getPlanConfig("free").commercialUse, false);
    assert.equal(getPlanConfig("starter").commercialUse, true);
    assert.equal(getPlanConfig("pro").commercialUse, true);
  });

  it("gates extra aspect ratios 1:1 and 16:9 to Starter & Pro while keeping 9:16 on all plans", () => {
    assert.equal(canUseAspectRatio("free", "9:16"), true);
    assert.equal(canUseAspectRatio("free", "1:1"), false);
    assert.equal(canUseAspectRatio("free", "16:9"), false);

    assert.equal(canUseAspectRatio("starter", "9:16"), true);
    assert.equal(canUseAspectRatio("starter", "1:1"), true);
    assert.equal(canUseAspectRatio("starter", "16:9"), true);

    assert.equal(canUseAspectRatio("pro", "9:16"), true);
    assert.equal(canUseAspectRatio("pro", "1:1"), true);
    assert.equal(canUseAspectRatio("pro", "16:9"), true);
  });

  it("gates moving-subject tracking and 4K export exclusively to Pro at 0 extra credits", () => {
    assert.equal(hasPlanFeature("free", "moving_subject_tracking"), false);
    assert.equal(hasPlanFeature("starter", "moving_subject_tracking"), false);
    assert.equal(hasPlanFeature("pro", "moving_subject_tracking"), true);

    assert.equal(hasPlanFeature("free", "export_4k"), false);
    assert.equal(hasPlanFeature("starter", "export_4k"), false);
    assert.equal(hasPlanFeature("pro", "export_4k"), true);

    assert.equal(hasPlanFeature("free", "link_import"), false);
    assert.equal(hasPlanFeature("starter", "link_import"), true);
    assert.equal(hasPlanFeature("pro", "link_import"), true);

    assert.equal(PLAN_CONFIG.free.maxImportFileSizeBytes < PLAN_CONFIG.starter.maxImportFileSizeBytes, true);
    assert.equal(PLAN_CONFIG.starter.maxImportFileSizeBytes < PLAN_CONFIG.pro.maxImportFileSizeBytes, true);
  });

  it("grants Pro full features automatically to configured admin emails", () => {
    assert.equal(isAdminEmail("fawazadekanmi19@gmail.com"), true);
    assert.equal(isAdminEmail("FawazAdekanmbi19@gmail.com"), true);
    assert.equal(isAdminEmail("regular@example.com"), false);

    assert.equal(resolveEffectivePlanTier("free", "fawazadekanmi19@gmail.com"), "pro");
    assert.equal(resolveEffectivePlanTier("free", "fawazadekanmbi19@gmail.com"), "pro");
    assert.equal(resolveEffectivePlanTier("free", "regular@example.com"), "free");
  });
});

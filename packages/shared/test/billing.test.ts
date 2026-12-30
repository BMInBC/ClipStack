import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_PAYSTACK_PLAN_CODES,
  formatNgn,
  formatUsd,
  getBachsProductId,
  getPaystackPlanCode,
  isBillingEventOutOfOrder,
  isProjectProtectedFromFreeCleanup,
  PAST_DUE_GRACE_PERIOD_MS,
  resolvePlanTierFromBachsProductId,
  resolvePlanTierFromPaystackCode,
  resolveSubscriptionEntitlement,
  toPaystackSubunit,
} from "../src/billing.js";
import { EXTRA_SEAT_CONFIG, PLAN_CONFIG } from "../src/plans.js";
import { bachsCheckoutSchema, paystackCheckoutSchema } from "../src/schemas.js";

describe("Paystack Billing Config & Helpers", () => {
  it("stores exact NGN plan prices matching the Paystack plan catalog", () => {
    assert.equal(PLAN_CONFIG.free.priceNgn, 0);
    assert.equal(PLAN_CONFIG.starter.priceNgn, 16800);
    assert.equal(PLAN_CONFIG.pro.priceNgn, 33600);
    assert.equal(EXTRA_SEAT_CONFIG.priceNgn, 8400);
    assert.equal(formatNgn(16800), "₦16,800");
    assert.equal(formatNgn(33600), "₦33,600");
  });

  it("maps Starter and Pro Paystack plan codes accurately and converts kobo", () => {
    assert.equal(getPaystackPlanCode("starter"), DEFAULT_PAYSTACK_PLAN_CODES.starter);
    assert.equal(getPaystackPlanCode("pro"), DEFAULT_PAYSTACK_PLAN_CODES.pro);

    assert.equal(
      resolvePlanTierFromPaystackCode("PLN_rwair66rymfgkjz"),
      "starter",
    );
    assert.equal(resolvePlanTierFromPaystackCode("PLN_52php2nr63dy907"), "pro");
    assert.equal(resolvePlanTierFromPaystackCode("PLN_unknown"), null);

    assert.equal(toPaystackSubunit(16800), 1680000);
    assert.equal(toPaystackSubunit(33600), 3360000);
    assert.equal(toPaystackSubunit(0), 0);
  });

  it("validates checkout payloads strictly to paid plan tiers", () => {
    assert.equal(paystackCheckoutSchema.safeParse({ planTier: "starter" }).success, true);
    assert.equal(paystackCheckoutSchema.safeParse({ planTier: "pro" }).success, true);
    assert.equal(paystackCheckoutSchema.safeParse({ planTier: "free" }).success, false);
  });
});

describe("Bachs Global Billing Config & Helpers", () => {
  it("formats USD prices and validates Bachs checkout payloads", () => {
    assert.equal(formatUsd(0), "$0");
    assert.equal(formatUsd(12), "$12");
    assert.equal(formatUsd(24), "$24");
    assert.equal(formatUsd(12.5), "$12.50");

    assert.equal(bachsCheckoutSchema.safeParse({ planTier: "starter" }).success, true);
    assert.equal(bachsCheckoutSchema.safeParse({ planTier: "pro" }).success, true);
    assert.equal(bachsCheckoutSchema.safeParse({ planTier: "free" }).success, false);
  });

  it("maps Starter and Pro Bachs product IDs from environment variables", () => {
    const prevStarter = process.env.BACHS_PRODUCT_STARTER;
    const prevPro = process.env.BACHS_PRODUCT_PRO;
    try {
      process.env.BACHS_PRODUCT_STARTER = "prod_starter_test";
      process.env.BACHS_PRODUCT_PRO = "prod_pro_test";

      assert.equal(getBachsProductId("starter"), "prod_starter_test");
      assert.equal(getBachsProductId("pro"), "prod_pro_test");
      assert.equal(resolvePlanTierFromBachsProductId("prod_starter_test"), "starter");
      assert.equal(resolvePlanTierFromBachsProductId("prod_pro_test"), "pro");
      assert.equal(resolvePlanTierFromBachsProductId("prod_other"), null);
    } finally {
      if (prevStarter === undefined) delete process.env.BACHS_PRODUCT_STARTER;
      else process.env.BACHS_PRODUCT_STARTER = prevStarter;
      if (prevPro === undefined) delete process.env.BACHS_PRODUCT_PRO;
      else process.env.BACHS_PRODUCT_PRO = prevPro;
    }
  });
});

describe("Subscription Entitlement Rules", () => {
  const baseNow = Date.parse("2026-12-30T12:00:00.000Z");
  const plusDays = (days: number) =>
    new Date(baseNow + days * 24 * 60 * 60 * 1000).toISOString();
  const minusDays = (days: number) =>
    new Date(baseNow - days * 24 * 60 * 60 * 1000).toISOString();

  it("keeps admin emails on Pro even when subscription_status is inactive", () => {
    const res = resolveSubscriptionEntitlement({
      planTier: "pro",
      email: "fawazadekanmbi19@gmail.com",
      subscriptionStatus: "inactive",
      currentPeriodEnd: null,
      hasProviderSubscription: false,
      nowMs: baseNow,
    });
    assert.equal(res.effectivePlanTier, "pro");
    assert.equal(res.isAdmin, true);
    assert.equal(res.hasActiveSubscription, false);
    assert.equal(res.accessReason, "admin");
    assert.equal(res.needsDowngrade, false);
  });

  it("gives normal free users free tier only", () => {
    const res = resolveSubscriptionEntitlement({
      planTier: "free",
      email: "user@example.com",
      subscriptionStatus: "inactive",
      nowMs: baseNow,
    });
    assert.equal(res.effectivePlanTier, "free");
    assert.equal(res.isAdmin, false);
    assert.equal(res.hasActiveSubscription, false);
    assert.equal(res.needsDowngrade, false);
  });

  it("grants active paid users full access and expires them if period passed", () => {
    const active = resolveSubscriptionEntitlement({
      planTier: "pro",
      email: "paid@example.com",
      subscriptionStatus: "active",
      currentPeriodEnd: plusDays(10),
      hasProviderSubscription: true,
      nowMs: baseNow,
    });
    assert.equal(active.effectivePlanTier, "pro");
    assert.equal(active.hasActiveSubscription, true);
    assert.equal(active.needsDowngrade, false);

    const expired = resolveSubscriptionEntitlement({
      planTier: "pro",
      email: "paid@example.com",
      subscriptionStatus: "active",
      currentPeriodEnd: minusDays(1),
      hasProviderSubscription: true,
      nowMs: baseNow,
    });
    assert.equal(expired.effectivePlanTier, "free");
    assert.equal(expired.hasActiveSubscription, false);
    assert.equal(expired.needsDowngrade, true);
    assert.equal(expired.downgradeReason, "expired");
  });

  it("keeps cancelled and non-renewing users paid until period end, then downgrades", () => {
    const nonRenewingValid = resolveSubscriptionEntitlement({
      planTier: "starter",
      email: "user@example.com",
      subscriptionStatus: "non_renewing",
      currentPeriodEnd: plusDays(5),
      hasProviderSubscription: true,
      nowMs: baseNow,
    });
    assert.equal(nonRenewingValid.effectivePlanTier, "starter");
    assert.equal(nonRenewingValid.hasActiveSubscription, false);
    assert.equal(nonRenewingValid.accessReason, "non_renewing_period");
    assert.equal(nonRenewingValid.needsDowngrade, false);

    const cancelledValid = resolveSubscriptionEntitlement({
      planTier: "pro",
      email: "user@example.com",
      subscriptionStatus: "cancelled",
      currentPeriodEnd: plusDays(2),
      hasProviderSubscription: true,
      nowMs: baseNow,
    });
    assert.equal(cancelledValid.effectivePlanTier, "pro");
    assert.equal(cancelledValid.accessReason, "cancelled_period");
    assert.equal(cancelledValid.needsDowngrade, false);

    const cancelledEnded = resolveSubscriptionEntitlement({
      planTier: "pro",
      email: "user@example.com",
      subscriptionStatus: "cancelled",
      currentPeriodEnd: minusDays(0.1),
      hasProviderSubscription: true,
      nowMs: baseNow,
    });
    assert.equal(cancelledEnded.effectivePlanTier, "free");
    assert.equal(cancelledEnded.needsDowngrade, true);
    assert.equal(cancelledEnded.downgradeReason, "cancelled");
  });

  it("applies a 3-day grace period for past_due, then downgrades to Free", () => {
    const withinGrace = resolveSubscriptionEntitlement({
      planTier: "pro",
      email: "user@example.com",
      subscriptionStatus: "past_due",
      pastDueSince: minusDays(2),
      hasProviderSubscription: true,
      nowMs: baseNow,
    });
    assert.equal(withinGrace.effectivePlanTier, "pro");
    assert.equal(withinGrace.accessReason, "past_due_grace");
    assert.equal(withinGrace.needsDowngrade, false);
    assert.equal(
      Date.parse(withinGrace.gracePeriodEndsAt!) - Date.parse(minusDays(2)),
      PAST_DUE_GRACE_PERIOD_MS,
    );

    const pastGrace = resolveSubscriptionEntitlement({
      planTier: "pro",
      email: "user@example.com",
      subscriptionStatus: "past_due",
      pastDueSince: minusDays(3.1),
      hasProviderSubscription: true,
      nowMs: baseNow,
    });
    assert.equal(pastGrace.effectivePlanTier, "free");
    assert.equal(pastGrace.accessReason, "past_due_expired");
    assert.equal(pastGrace.needsDowngrade, true);
    assert.equal(pastGrace.downgradeReason, "past_due_expired");

    const noTimestamp = resolveSubscriptionEntitlement({
      planTier: "pro",
      email: "user@example.com",
      subscriptionStatus: "past_due",
      pastDueSince: null,
      currentPeriodEnd: null,
      hasProviderSubscription: true,
      nowMs: baseNow,
    });
    assert.equal(noTimestamp.effectivePlanTier, "free");
    assert.equal(noTimestamp.needsDowngrade, true);
  });

  it("preserves non-admin manual grants until reviewed explicitly", () => {
    const manual = resolveSubscriptionEntitlement({
      planTier: "pro",
      email: "vip@example.com",
      subscriptionStatus: "inactive",
      currentPeriodEnd: null,
      hasProviderSubscription: false,
      nowMs: baseNow,
    });
    assert.equal(manual.effectivePlanTier, "pro");
    assert.equal(manual.isManualGrant, true);
    assert.equal(manual.needsDowngrade, false);
    assert.equal(manual.hasActiveSubscription, false);
    assert.equal(manual.accessReason, "manual_grant");
  });

  it("detects out-of-order billing events and protects lapsed paid projects from cleanup", () => {
    assert.equal(
      isBillingEventOutOfOrder({
        existingLastEventAt: "2026-12-30T12:00:00.000Z",
        incomingEventAtMs: Date.parse("2026-12-30T11:55:00.000Z"),
      }),
      true,
    );
    assert.equal(
      isBillingEventOutOfOrder({
        existingLastEventAt: "2026-12-30T12:00:00.000Z",
        incomingEventAtMs: Date.parse("2026-12-30T12:05:00.000Z"),
      }),
      false,
    );

    assert.equal(
      isProjectProtectedFromFreeCleanup({
        projectCreatedAt: "2026-11-01T00:00:00.000Z",
        billingOwner: { downgraded_from_paid_at: "2026-12-01T00:00:00.000Z" },
      }),
      true,
    );
    assert.equal(
      isProjectProtectedFromFreeCleanup({
        projectCreatedAt: "2026-12-10T00:00:00.000Z",
        billingOwner: { downgraded_from_paid_at: "2026-12-01T00:00:00.000Z" },
      }),
      false,
    );
    assert.equal(
      isProjectProtectedFromFreeCleanup({
        projectCreatedAt: "2026-10-01T00:00:00.000Z",
        billingOwner: { had_paid_plan: true },
      }),
      true,
    );
    assert.equal(
      isProjectProtectedFromFreeCleanup({
        projectCreatedAt: "2026-10-01T00:00:00.000Z",
        billingOwner: { plan_tier: "free" },
        hasPriorPaidEvent: false,
      }),
      false,
    );
  });
});

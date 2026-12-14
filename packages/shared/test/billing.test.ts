import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_PAYSTACK_PLAN_CODES,
  formatNgn,
  getPaystackPlanCode,
  resolvePlanTierFromPaystackCode,
  toPaystackSubunit,
} from "../src/billing.js";
import { EXTRA_SEAT_CONFIG, PLAN_CONFIG } from "../src/plans.js";
import { paystackCheckoutSchema } from "../src/schemas.js";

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

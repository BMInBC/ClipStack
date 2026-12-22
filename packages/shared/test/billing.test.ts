import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_PAYSTACK_PLAN_CODES,
  formatNgn,
  formatUsd,
  getBachsProductId,
  getPaystackPlanCode,
  resolvePlanTierFromBachsProductId,
  resolvePlanTierFromPaystackCode,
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

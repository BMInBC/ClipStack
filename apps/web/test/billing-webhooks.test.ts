import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import {
  verifyBachsWebhookSignature,
  verifyPaystackWebhookSignature,
} from "../src/lib/webhook-signatures.js";

describe("Bachs webhook signature verification", () => {
  it("accepts valid V2 HMAC-SHA256 signatures and rejects tampered/replayed/missing ones", () => {
    const prev = process.env.BACHS_WEBHOOK_SECRET;
    process.env.BACHS_WEBHOOK_SECRET = "whsec_test_bachs_secret";
    try {
      const nowSec = 1_767_000_000;
      const body = JSON.stringify({ id: "evt_1", type: "collection.succeeded" });
      const sig = createHmac("sha256", "whsec_test_bachs_secret")
        .update(`${nowSec}.${body}`, "utf8")
        .digest("hex");

      // Valid V2
      assert.equal(
        verifyBachsWebhookSignature({
          rawBody: body,
          signatureV2Header: `t=${nowSec},v1=${sig}`,
          nowSec,
        }),
        true,
      );

      // Tampered body
      assert.equal(
        verifyBachsWebhookSignature({
          rawBody: `${body} `,
          signatureV2Header: `t=${nowSec},v1=${sig}`,
          nowSec,
        }),
        false,
      );

      // Replayed / expired (> 300s)
      assert.equal(
        verifyBachsWebhookSignature({
          rawBody: body,
          signatureV2Header: `t=${nowSec - 301},v1=${sig}`,
          nowSec,
        }),
        false,
      );

      // Missing header
      assert.equal(
        verifyBachsWebhookSignature({
          rawBody: body,
          signatureV2Header: null,
          nowSec,
        }),
        false,
      );

      // Valid legacy header
      assert.equal(
        verifyBachsWebhookSignature({
          rawBody: body,
          signatureV2Header: null,
          legacySignatureHeader: sig,
          timestampHeader: String(nowSec),
          nowSec,
        }),
        true,
      );

      // Missing secret fails closed
      delete process.env.BACHS_WEBHOOK_SECRET;
      assert.equal(
        verifyBachsWebhookSignature({
          rawBody: body,
          signatureV2Header: `t=${nowSec},v1=${sig}`,
          nowSec,
        }),
        false,
      );
    } finally {
      if (prev === undefined) delete process.env.BACHS_WEBHOOK_SECRET;
      else process.env.BACHS_WEBHOOK_SECRET = prev;
    }
  });
});

describe("Paystack webhook signature verification", () => {
  it("accepts valid HMAC-SHA512 signatures and rejects tampered/missing/wrong-secret ones", () => {
    const prevWebhook = process.env.PAYSTACK_WEBHOOK_SECRET;
    const prevSecret = process.env.PAYSTACK_SECRET_KEY;
    process.env.PAYSTACK_WEBHOOK_SECRET = "pk_whsec_test_secret";
    delete process.env.PAYSTACK_SECRET_KEY;
    try {
      const body = JSON.stringify({ event: "charge.success", data: { reference: "ref_1" } });
      const sig = createHmac("sha512", "pk_whsec_test_secret")
        .update(body, "utf8")
        .digest("hex");

      assert.equal(verifyPaystackWebhookSignature(body, sig), true);
      assert.equal(verifyPaystackWebhookSignature(`${body}x`, sig), false);
      assert.equal(verifyPaystackWebhookSignature(body, "deadbeef"), false);
      assert.equal(verifyPaystackWebhookSignature(body, null), false);

      delete process.env.PAYSTACK_WEBHOOK_SECRET;
      assert.equal(verifyPaystackWebhookSignature(body, sig), false);
    } finally {
      if (prevWebhook === undefined) delete process.env.PAYSTACK_WEBHOOK_SECRET;
      else process.env.PAYSTACK_WEBHOOK_SECRET = prevWebhook;
      if (prevSecret === undefined) delete process.env.PAYSTACK_SECRET_KEY;
      else process.env.PAYSTACK_SECRET_KEY = prevSecret;
    }
  });
});

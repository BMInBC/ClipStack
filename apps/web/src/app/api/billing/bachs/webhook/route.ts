import { NextResponse } from "next/server";
import { isAdminEmail, type SubscriptionStatus } from "@clipstack/shared";
import {
  recordAndApplyBachsUpgrade,
  resolvePaidPlanTierFromBachsPayload,
  verifyBachsWebhookSignature,
} from "@/lib/bachs";
import { pool } from "@/lib/db";
import { ensureAppSchema } from "@/lib/schema";

interface BachsWebhookPayload {
  id?: string;
  event?: string;
  type?: string;
  data?: {
    id?: string;
    object?: Record<string, unknown>;
    status?: string;
    customer_id?: string;
    subscription_id?: string;
    checkout_id?: string;
    product_id?: string;
    amount?: number;
    amount_total?: number;
    currency?: string;
    current_period_end?: string;
    cancel_at_period_end?: boolean;
    customer?: { id?: string; email?: string };
    product_cart?: Array<{ product_id?: string }>;
    metadata?: Record<string, unknown>;
  };
}

async function resolveUserId(params: {
  metadataUserId?: unknown;
  customerId?: string | null;
  subscriptionId?: string | null;
  email?: string | null;
}): Promise<string | null> {
  if (
    typeof params.metadataUserId === "string" &&
    params.metadataUserId.trim().length > 0
  ) {
    const byId = await pool.query<{ id: string }>(
      "SELECT id FROM users WHERE id = $1 LIMIT 1",
      [params.metadataUserId.trim()],
    );
    if (byId.rows[0]?.id) return byId.rows[0].id;
  }

  if (params.subscriptionId) {
    const bySub = await pool.query<{ id: string }>(
      "SELECT id FROM users WHERE bachs_subscription_id = $1 LIMIT 1",
      [params.subscriptionId],
    );
    if (bySub.rows[0]?.id) return bySub.rows[0].id;
  }

  if (params.customerId) {
    const byCust = await pool.query<{ id: string }>(
      "SELECT id FROM users WHERE bachs_customer_id = $1 LIMIT 1",
      [params.customerId],
    );
    if (byCust.rows[0]?.id) return byCust.rows[0].id;
  }

  if (params.email) {
    const byEmail = await pool.query<{ id: string }>(
      "SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1",
      [params.email.trim()],
    );
    if (byEmail.rows[0]?.id) return byEmail.rows[0].id;
  }

  return null;
}

export async function POST(request: Request) {
  try {
    const rawBody = await request.text();
    const sigV2 = request.headers.get("x-bachs-signature-v2");
    const sigLegacy = request.headers.get("x-bachs-signature");
    const tsHeader = request.headers.get("x-bachs-timestamp");

    if (
      !verifyBachsWebhookSignature({
        rawBody,
        signatureV2Header: sigV2,
        legacySignatureHeader: sigLegacy,
        timestampHeader: tsHeader,
      })
    ) {
      return NextResponse.json(
        { error: "Invalid Bachs webhook signature" },
        { status: 401 },
      );
    }

    const payload = JSON.parse(rawBody) as BachsWebhookPayload;
    const eventType = String(payload.type || payload.event || "").trim();
    const rawData = (payload.data?.object ?? payload.data ?? {}) as NonNullable<
      BachsWebhookPayload["data"]
    >;

    if (!eventType) {
      return NextResponse.json({ received: true });
    }

    await ensureAppSchema();

    const customerId = rawData.customer_id ?? rawData.customer?.id ?? null;
    const subscriptionId =
      eventType.startsWith("customer.subscription.")
        ? (rawData.id ?? rawData.subscription_id ?? null)
        : (rawData.subscription_id ?? null);
    const reference = rawData.checkout_id ?? rawData.id ?? payload.id ?? null;
    const email = rawData.customer?.email ?? null;
    const metadata = rawData.metadata ?? {};

    const userId = await resolveUserId({
      metadataUserId: metadata.userId,
      customerId,
      subscriptionId,
      email,
    });

    if (!userId) {
      console.warn(
        `[POST /api/billing/bachs/webhook] Could not match user for event ${eventType} (ref=${reference})`,
      );
      return NextResponse.json({ received: true });
    }

    const eventKey = `bachs:${eventType}:${payload.id || reference || Date.now()}`;
    const productId =
      rawData.product_id ?? rawData.product_cart?.[0]?.product_id ?? null;
    const amountMinor =
      typeof rawData.amount_total === "number"
        ? rawData.amount_total
        : typeof rawData.amount === "number"
          ? rawData.amount
          : null;

    if (
      eventType === "checkout.completed" ||
      eventType === "collection.succeeded" ||
      eventType === "customer.subscription.created"
    ) {
      const planTier = resolvePaidPlanTierFromBachsPayload({
        productId,
        metadataPlanTier: metadata.planTier,
        amountCents: amountMinor,
      });

      if (planTier) {
        await recordAndApplyBachsUpgrade({
          eventKey,
          eventType,
          userId,
          planTier,
          amountMinor,
          currency: rawData.currency ?? "USD",
          reference,
          customerId,
          subscriptionId,
          currentPeriodEnd: rawData.current_period_end ?? null,
          status: "active",
          rawPayload: payload,
        });
      }
      return NextResponse.json({ received: true });
    }

    if (eventType === "customer.subscription.updated") {
      const subStatus: SubscriptionStatus =
        rawData.cancel_at_period_end
          ? "non_renewing"
          : rawData.status === "past_due"
            ? "past_due"
            : rawData.status === "canceled" || rawData.status === "cancelled"
              ? "cancelled"
              : "active";

      const planTier = resolvePaidPlanTierFromBachsPayload({
        productId,
        metadataPlanTier: metadata.planTier,
        amountCents: amountMinor,
      });

      await pool.query(
        `INSERT INTO billing_events (
           provider, event_key, event_type, user_id, plan_tier, amount_kobo, currency, reference, subscription_code, raw_payload
         ) VALUES ('bachs', $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
         ON CONFLICT (event_key) DO NOTHING`,
        [
          eventKey,
          eventType,
          userId,
          planTier,
          amountMinor,
          (rawData.currency || "USD").toUpperCase(),
          reference,
          subscriptionId,
          JSON.stringify(payload),
        ],
      );

      await pool.query(
        `UPDATE users
         SET subscription_status = $2,
             plan_tier = COALESCE($3, plan_tier),
             bachs_customer_id = COALESCE($4, bachs_customer_id),
             bachs_subscription_id = COALESCE($5, bachs_subscription_id),
             current_period_end = COALESCE($6::timestamptz, current_period_end)
         WHERE id = $1`,
        [
          userId,
          subStatus,
          planTier,
          customerId,
          subscriptionId,
          rawData.current_period_end ?? null,
        ],
      );

      return NextResponse.json({ received: true });
    }

    if (eventType === "collection.failed") {
      await pool.query(
        `INSERT INTO billing_events (
           provider, event_key, event_type, user_id, plan_tier, amount_kobo, currency, reference, subscription_code, raw_payload
         ) VALUES ('bachs', $1, $2, $3, NULL, $4, $5, $6, $7, $8::jsonb)
         ON CONFLICT (event_key) DO NOTHING`,
        [
          eventKey,
          eventType,
          userId,
          amountMinor,
          (rawData.currency || "USD").toUpperCase(),
          reference,
          subscriptionId,
          JSON.stringify(payload),
        ],
      );
      await pool.query(
        `UPDATE users SET subscription_status = 'past_due' WHERE id = $1`,
        [userId],
      );
      return NextResponse.json({ received: true });
    }

    if (eventType === "customer.subscription.deleted") {
      const userRes = await pool.query<{ email: string }>(
        "SELECT email FROM users WHERE id = $1 LIMIT 1",
        [userId],
      );
      const userEmail = userRes.rows[0]?.email;
      const downgradeTier = isAdminEmail(userEmail) ? "pro" : "free";

      await pool.query(
        `INSERT INTO billing_events (
           provider, event_key, event_type, user_id, plan_tier, amount_kobo, currency, reference, subscription_code, raw_payload
         ) VALUES ('bachs', $1, $2, $3, $4, NULL, $5, $6, $7, $8::jsonb)
         ON CONFLICT (event_key) DO NOTHING`,
        [
          eventKey,
          eventType,
          userId,
          downgradeTier,
          (rawData.currency || "USD").toUpperCase(),
          reference,
          subscriptionId,
          JSON.stringify(payload),
        ],
      );

      await pool.query(
        `UPDATE users
         SET plan_tier = $2,
             subscription_status = 'cancelled'
         WHERE id = $1`,
        [userId, downgradeTier],
      );
      return NextResponse.json({ received: true });
    }

    return NextResponse.json({ received: true });
  } catch (err) {
    console.error("[POST /api/billing/bachs/webhook]", err);
    return NextResponse.json(
      { error: "Webhook processing failed" },
      { status: 500 },
    );
  }
}

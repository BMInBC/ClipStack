import { NextResponse } from "next/server";
import { isAdminEmail } from "@clipstack/shared";
import { pool } from "@/lib/db";
import {
  recordAndApplyPaystackUpgrade,
  resolvePaidPlanTierFromPayload,
  verifyPaystackWebhookSignature,
} from "@/lib/paystack";
import { ensureAppSchema } from "@/lib/schema";

interface PaystackWebhookBody {
  event?: string;
  data?: {
    id?: number | string;
    reference?: string;
    amount?: number;
    currency?: string;
    status?: string;
    subscription_code?: string;
    email_token?: string;
    next_payment_date?: string;
    plan?: string | { plan_code?: string };
    plan_object?: { plan_code?: string };
    customer?: { customer_code?: string; email?: string };
    subscription?: {
      subscription_code?: string;
      email_token?: string;
      next_payment_date?: string;
    };
    metadata?: {
      userId?: string;
      planTier?: string;
    };
  };
}

async function resolveUserIdFromWebhook(
  data: NonNullable<PaystackWebhookBody["data"]>,
): Promise<string | null> {
  if (typeof data.metadata?.userId === "string" && data.metadata.userId.trim()) {
    return data.metadata.userId.trim();
  }

  const subCode =
    data.subscription_code || data.subscription?.subscription_code;
  if (subCode) {
    const bySub = await pool.query<{ id: string }>(
      "SELECT id FROM users WHERE paystack_subscription_code = $1 LIMIT 1",
      [subCode],
    );
    if (bySub.rows[0]) return bySub.rows[0].id;
  }

  const custCode = data.customer?.customer_code;
  if (custCode) {
    const byCust = await pool.query<{ id: string }>(
      "SELECT id FROM users WHERE paystack_customer_code = $1 LIMIT 1",
      [custCode],
    );
    if (byCust.rows[0]) return byCust.rows[0].id;
  }

  const email = data.customer?.email?.trim().toLowerCase();
  if (email) {
    const byEmail = await pool.query<{ id: string }>(
      "SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1",
      [email],
    );
    if (byEmail.rows[0]) return byEmail.rows[0].id;
  }

  return null;
}

export async function POST(request: Request) {
  try {
    const rawBody = await request.text();
    const signature = request.headers.get("x-paystack-signature");

    if (!verifyPaystackWebhookSignature(rawBody, signature)) {
      return NextResponse.json(
        { error: "Invalid Paystack webhook signature" },
        { status: 401 },
      );
    }

    await ensureAppSchema();
    const payload = JSON.parse(rawBody) as PaystackWebhookBody;
    const event = payload.event ?? "";
    const data = payload.data;
    if (!event || !data) {
      return NextResponse.json({ received: true });
    }

    const userId = await resolveUserIdFromWebhook(data);
    if (!userId) {
      return NextResponse.json({ received: true, unmatched: true });
    }

    const planCode =
      data.plan_object?.plan_code ||
      (typeof data.plan === "string" ? data.plan : data.plan?.plan_code) ||
      null;
    const subscriptionCode =
      data.subscription_code || data.subscription?.subscription_code || null;
    const emailToken =
      data.email_token || data.subscription?.email_token || null;
    const eventKey = `${event}:${data.reference || subscriptionCode || data.id || Date.now()}`;

    if (event === "charge.success" || event === "subscription.create") {
      if (event === "charge.success" && data.status && data.status !== "success") {
        return NextResponse.json({ received: true });
      }
      const resolvedTier = resolvePaidPlanTierFromPayload({
        planCode,
        metadataPlanTier: data.metadata?.planTier,
        amountKobo: typeof data.amount === "number" ? data.amount : null,
      });
      if (resolvedTier) {
        await recordAndApplyPaystackUpgrade({
          eventKey,
          eventType: event,
          userId,
          planTier: resolvedTier,
          amountKobo: typeof data.amount === "number" ? data.amount : null,
          currency: data.currency ?? "NGN",
          reference: data.reference ?? null,
          customerCode: data.customer?.customer_code ?? null,
          subscriptionCode,
          emailToken,
          nextPaymentDate:
            data.next_payment_date || data.subscription?.next_payment_date || null,
          status: "active",
          rawPayload: payload,
        });
      }
      return NextResponse.json({ received: true });
    }

    await pool.query(
      `INSERT INTO billing_events (
         provider, event_key, event_type, user_id, plan_tier, amount_kobo, currency, reference, subscription_code, raw_payload
       ) VALUES ('paystack', $1, $2, $3, NULL, $4, $5, $6, $7, $8::jsonb)
       ON CONFLICT (event_key) DO NOTHING`,
      [
        eventKey,
        event,
        userId,
        typeof data.amount === "number" ? data.amount : null,
        data.currency ?? "NGN",
        data.reference ?? null,
        subscriptionCode,
        JSON.stringify(payload),
      ],
    );

    if (event === "invoice.payment_failed") {
      await pool.query(
        "UPDATE users SET subscription_status = 'past_due' WHERE id = $1",
        [userId],
      );
    } else if (event === "subscription.not_renew") {
      await pool.query(
        "UPDATE users SET subscription_status = 'non_renewing' WHERE id = $1",
        [userId],
      );
    } else if (event === "subscription.disable") {
      const userRes = await pool.query<{ email: string }>(
        "SELECT email FROM users WHERE id = $1 LIMIT 1",
        [userId],
      );
      const email = userRes.rows[0]?.email;
      const keepPro = isAdminEmail(email);
      await pool.query(
        `UPDATE users
         SET subscription_status = 'cancelled',
             plan_tier = CASE WHEN $2 THEN 'pro' ELSE 'free' END
         WHERE id = $1`,
        [userId, keepPro],
      );
    }

    return NextResponse.json({ received: true });
  } catch (err) {
    console.error("[POST /api/billing/paystack/webhook]", err);
    return NextResponse.json(
      { error: "Webhook processing error" },
      { status: 500 },
    );
  }
}

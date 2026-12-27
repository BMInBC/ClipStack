import { NextResponse } from "next/server";
import { isAdminEmail } from "@clipstack/shared";
import { normalizeDocId, nowIso } from "@clipstack/shared/firestore";
import { COLLECTIONS, db } from "@/lib/db";
import {
  recordAndApplyPaystackUpgrade,
  resolvePaidPlanTierFromPayload,
  verifyPaystackWebhookSignature,
} from "@/lib/paystack";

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
    const snap = await db
      .collection(COLLECTIONS.users)
      .where("paystack_subscription_code", "==", subCode)
      .limit(1)
      .get();
    if (!snap.empty) return snap.docs[0]!.id;
  }

  const custCode = data.customer?.customer_code;
  if (custCode) {
    const snap = await db
      .collection(COLLECTIONS.users)
      .where("paystack_customer_code", "==", custCode)
      .limit(1)
      .get();
    if (!snap.empty) return snap.docs[0]!.id;
  }

  const email = data.customer?.email?.trim().toLowerCase();
  if (email) {
    const snap = await db
      .collection(COLLECTIONS.users)
      .where("email", "==", email)
      .limit(1)
      .get();
    if (!snap.empty) return snap.docs[0]!.id;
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

    const docId = normalizeDocId(eventKey);
    const eventRef = db.collection(COLLECTIONS.billingEvents).doc(docId);
    const existing = await eventRef.get();
    if (!existing.exists) {
      await eventRef.set({
        id: docId,
        provider: "paystack",
        event_key: eventKey,
        event_type: event,
        user_id: userId,
        plan_tier: null,
        amount_kobo: typeof data.amount === "number" ? data.amount : null,
        currency: data.currency ?? "NGN",
        reference: data.reference ?? null,
        subscription_code: subscriptionCode,
        raw_payload: payload,
        created_at: nowIso(),
      });
    }

    const userRef = db.collection(COLLECTIONS.users).doc(userId);
    if (event === "invoice.payment_failed") {
      await userRef.update({ subscription_status: "past_due" });
    } else if (event === "subscription.not_renew") {
      await userRef.update({ subscription_status: "non_renewing" });
    } else if (event === "subscription.disable") {
      const userSnap = await userRef.get();
      const email = userSnap.data()?.email as string | undefined;
      const keepPro = isAdminEmail(email);
      await userRef.update({
        subscription_status: "cancelled",
        plan_tier: keepPro ? "pro" : "free",
      });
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

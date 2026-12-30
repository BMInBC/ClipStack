import { NextResponse } from "next/server";
import { isAdminEmail, isBillingEventOutOfOrder } from "@clipstack/shared";
import { normalizeDocId, nowIso } from "@clipstack/shared/firestore";
import { COLLECTIONS, db } from "@/lib/db";
import {
  getPaystackSubscription,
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
    paid_at?: string;
    created_at?: string;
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

function parseValidIso(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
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
    const eventCreatedAt =
      parseValidIso(data.paid_at) ?? parseValidIso(data.created_at) ?? nowIso();
    const eventCreatedMs = Date.parse(eventCreatedAt);

    let nextPaymentDate =
      parseValidIso(data.next_payment_date) ??
      parseValidIso(data.subscription?.next_payment_date);
    if (
      !nextPaymentDate &&
      subscriptionCode &&
      (event === "charge.success" ||
        event === "subscription.create" ||
        event === "subscription.not_renew")
    ) {
      const sub = await getPaystackSubscription(subscriptionCode);
      nextPaymentDate = parseValidIso(sub?.next_payment_date);
    }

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
          nextPaymentDate,
          status: "active",
          eventCreatedAt,
          rawPayload: payload,
        });
      }
      return NextResponse.json({ received: true });
    }

    const docId = normalizeDocId(eventKey);
    const eventRef = db.collection(COLLECTIONS.billingEvents).doc(docId);
    const userRef = db.collection(COLLECTIONS.users).doc(userId);

    const result = await db.runTransaction(async (tx) => {
      const [eventSnap, userSnap] = await Promise.all([
        tx.get(eventRef),
        tx.get(userRef),
      ]);

      if (eventSnap.exists) {
        return { duplicate: true, stale: false };
      }

      tx.set(eventRef, {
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

      if (!userSnap.exists) {
        return { duplicate: false, stale: false };
      }

      const userData = (userSnap.data() ?? {}) as Record<string, unknown>;
      if (
        isBillingEventOutOfOrder({
          existingLastEventAt: userData.last_billing_event_at,
          incomingEventAtMs: eventCreatedMs,
        })
      ) {
        return { duplicate: false, stale: true };
      }

      const email = userData.email as string | undefined;
      const keepPro = isAdminEmail(email);
      const effectivePeriodEnd =
        nextPaymentDate ??
        parseValidIso(userData.current_period_end as string | undefined);
      const periodStillActive =
        effectivePeriodEnd !== null && Date.parse(effectivePeriodEnd) > Date.now();

      if (event === "invoice.payment_failed") {
        const patch: Record<string, unknown> = {
          subscription_status: "past_due",
          last_billing_event_at: eventCreatedAt,
        };
        if (userData.subscription_status !== "past_due" || !userData.past_due_since) {
          patch.past_due_since = eventCreatedAt;
        }
        tx.update(userRef, patch);
      } else if (event === "subscription.not_renew") {
        const patch: Record<string, unknown> = {
          subscription_status: "non_renewing",
          last_billing_event_at: eventCreatedAt,
          had_paid_plan: true,
        };
        if (nextPaymentDate) patch.current_period_end = nextPaymentDate;
        tx.update(userRef, patch);
      } else if (event === "subscription.disable") {
        const patch: Record<string, unknown> = {
          subscription_status: "cancelled",
          last_billing_event_at: eventCreatedAt,
          had_paid_plan: true,
        };
        if (nextPaymentDate) patch.current_period_end = nextPaymentDate;
        if (!periodStillActive || keepPro) {
          patch.plan_tier = keepPro ? "pro" : "free";
          if (!keepPro && !userData.downgraded_from_paid_at) {
            patch.downgraded_from_paid_at = nowIso();
          }
        }
        tx.update(userRef, patch);
      }

      return { duplicate: false, stale: false };
    });

    return NextResponse.json({ received: true, ...result });
  } catch (err) {
    console.error("[POST /api/billing/paystack/webhook]", err);
    return NextResponse.json(
      { error: "Webhook processing error" },
      { status: 500 },
    );
  }
}

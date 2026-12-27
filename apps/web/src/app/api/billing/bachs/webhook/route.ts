import { NextResponse } from "next/server";
import { isAdminEmail, type SubscriptionStatus } from "@clipstack/shared";
import { normalizeDocId, nowIso } from "@clipstack/shared/firestore";
import {
  recordAndApplyBachsUpgrade,
  resolvePaidPlanTierFromBachsPayload,
  verifyBachsWebhookSignature,
} from "@/lib/bachs";
import { COLLECTIONS, db } from "@/lib/db";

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
    const snap = await db
      .collection(COLLECTIONS.users)
      .doc(params.metadataUserId.trim())
      .get();
    if (snap.exists) return snap.id;
  }

  if (params.subscriptionId) {
    const snap = await db
      .collection(COLLECTIONS.users)
      .where("bachs_subscription_id", "==", params.subscriptionId)
      .limit(1)
      .get();
    if (!snap.empty) return snap.docs[0]!.id;
  }

  if (params.customerId) {
    const snap = await db
      .collection(COLLECTIONS.users)
      .where("bachs_customer_id", "==", params.customerId)
      .limit(1)
      .get();
    if (!snap.empty) return snap.docs[0]!.id;
  }

  if (params.email) {
    const snap = await db
      .collection(COLLECTIONS.users)
      .where("email", "==", params.email.trim().toLowerCase())
      .limit(1)
      .get();
    if (!snap.empty) return snap.docs[0]!.id;
  }

  return null;
}

async function writeBillingEventIdempotent(doc: {
  eventKey: string;
  eventType: string;
  userId: string;
  planTier: string | null;
  amountMinor: number | null;
  currency: string;
  reference: string | null;
  subscriptionId: string | null;
  rawPayload: unknown;
}): Promise<void> {
  const docId = normalizeDocId(doc.eventKey);
  const ref = db.collection(COLLECTIONS.billingEvents).doc(docId);
  const snap = await ref.get();
  if (!snap.exists) {
    await ref.set({
      id: docId,
      provider: "bachs",
      event_key: doc.eventKey,
      event_type: doc.eventType,
      user_id: doc.userId,
      plan_tier: doc.planTier,
      amount_kobo: doc.amountMinor,
      currency: doc.currency,
      reference: doc.reference,
      subscription_code: doc.subscriptionId,
      raw_payload: doc.rawPayload ?? {},
      created_at: nowIso(),
    });
  }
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
    const currency = (rawData.currency || "USD").toUpperCase();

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
          currency,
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

    const userRef = db.collection(COLLECTIONS.users).doc(userId);

    if (eventType === "customer.subscription.updated") {
      const subStatus: SubscriptionStatus = rawData.cancel_at_period_end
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

      await writeBillingEventIdempotent({
        eventKey,
        eventType,
        userId,
        planTier,
        amountMinor,
        currency,
        reference,
        subscriptionId,
        rawPayload: payload,
      });

      const patch: Record<string, unknown> = { subscription_status: subStatus };
      if (planTier) patch.plan_tier = planTier;
      if (customerId) patch.bachs_customer_id = customerId;
      if (subscriptionId) patch.bachs_subscription_id = subscriptionId;
      if (rawData.current_period_end) {
        patch.current_period_end = rawData.current_period_end;
      }
      await userRef.update(patch);
      return NextResponse.json({ received: true });
    }

    if (eventType === "collection.failed") {
      await writeBillingEventIdempotent({
        eventKey,
        eventType,
        userId,
        planTier: null,
        amountMinor,
        currency,
        reference,
        subscriptionId,
        rawPayload: payload,
      });
      await userRef.update({ subscription_status: "past_due" });
      return NextResponse.json({ received: true });
    }

    if (eventType === "customer.subscription.deleted") {
      const userSnap = await userRef.get();
      const userEmail = userSnap.data()?.email as string | undefined;
      const downgradeTier = isAdminEmail(userEmail) ? "pro" : "free";

      await writeBillingEventIdempotent({
        eventKey,
        eventType,
        userId,
        planTier: downgradeTier,
        amountMinor: null,
        currency,
        reference,
        subscriptionId,
        rawPayload: payload,
      });

      await userRef.update({
        plan_tier: downgradeTier,
        subscription_status: "cancelled",
      });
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

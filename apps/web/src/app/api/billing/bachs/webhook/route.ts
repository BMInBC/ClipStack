import { NextResponse } from "next/server";
import {
  isAdminEmail,
  isBillingEventOutOfOrder,
  type SubscriptionStatus,
} from "@clipstack/shared";
import { normalizeDocId, nowIso } from "@clipstack/shared/firestore";
import {
  getBachsSubscription,
  recordAndApplyBachsUpgrade,
  resolvePaidPlanTierFromBachsPayload,
  verifyBachsWebhookSignature,
} from "@/lib/bachs";
import { COLLECTIONS, db } from "@/lib/db";

interface BachsWebhookPayload {
  id?: string;
  event?: string;
  type?: string;
  created_at?: string;
  timestamp?: string | number;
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
    next_billing_date?: string;
    created_at?: string;
    updated_at?: string;
    paid_at?: string;
    cancel_at_period_end?: boolean;
    customer?: { id?: string; email?: string };
    product_cart?: Array<{ product_id?: string }>;
    metadata?: Record<string, unknown>;
  };
}

function parseEventTimestampIso(
  payload: BachsWebhookPayload,
  rawData: NonNullable<BachsWebhookPayload["data"]>,
  sigV2Header: string | null,
  tsHeader: string | null,
): string {
  const candidates: Array<unknown> = [
    rawData.updated_at,
    rawData.paid_at,
    payload.created_at,
    rawData.created_at,
    payload.timestamp,
  ];

  for (const c of candidates) {
    if (typeof c === "string" && Number.isFinite(Date.parse(c))) {
      return new Date(Date.parse(c)).toISOString();
    }
    if (typeof c === "number" && Number.isFinite(c)) {
      const ms = c > 1e12 ? c : c * 1000;
      return new Date(ms).toISOString();
    }
  }

  let headerTs: string | null = tsHeader?.trim() || null;
  if (!headerTs && sigV2Header) {
    const match = sigV2Header.match(/(?:^|,)\s*t=(\d+)/);
    if (match?.[1]) headerTs = match[1];
  }
  if (headerTs) {
    const num = Number.parseInt(headerTs, 10);
    if (Number.isFinite(num) && num > 0) {
      return new Date(num * 1000).toISOString();
    }
  }

  return nowIso();
}

function parseValidIso(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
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
    const eventCreatedAt = parseEventTimestampIso(payload, rawData, sigV2, tsHeader);
    const eventCreatedMs = Date.parse(eventCreatedAt);

    const productId =
      rawData.product_id ?? rawData.product_cart?.[0]?.product_id ?? null;
    const amountMinor =
      typeof rawData.amount_total === "number"
        ? rawData.amount_total
        : typeof rawData.amount === "number"
          ? rawData.amount
          : null;
    const currency = (rawData.currency || "USD").toUpperCase();

    let currentPeriodEnd =
      parseValidIso(rawData.current_period_end) ??
      parseValidIso(rawData.next_billing_date);
    if (
      !currentPeriodEnd &&
      subscriptionId &&
      (eventType === "checkout.completed" ||
        eventType === "collection.succeeded" ||
        eventType === "customer.subscription.created" ||
        eventType === "customer.subscription.updated")
    ) {
      const sub = await getBachsSubscription(subscriptionId);
      currentPeriodEnd =
        parseValidIso(sub?.current_period_end) ??
        parseValidIso(sub?.next_billing_date);
    }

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
          currentPeriodEnd,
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

      const planTier =
        eventType === "customer.subscription.updated"
          ? resolvePaidPlanTierFromBachsPayload({
              productId,
              metadataPlanTier: metadata.planTier,
              amountCents: amountMinor,
            })
          : eventType === "customer.subscription.deleted"
            ? isAdminEmail(userSnap.data()?.email as string | undefined)
              ? "pro"
              : "free"
            : null;

      tx.set(eventRef, {
        id: docId,
        provider: "bachs",
        event_key: eventKey,
        event_type: eventType,
        user_id: userId,
        plan_tier: planTier,
        amount_kobo:
          eventType === "customer.subscription.deleted" ? null : amountMinor,
        currency,
        reference,
        subscription_code: subscriptionId,
        raw_payload: payload ?? {},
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

      const userEmail =
        typeof userData.email === "string" ? userData.email : undefined;
      const keepProForAdmin = isAdminEmail(userEmail);
      const effectivePeriodEnd =
        currentPeriodEnd ?? parseValidIso(userData.current_period_end as string | undefined);
      const periodStillActive =
        effectivePeriodEnd !== null && Date.parse(effectivePeriodEnd) > Date.now();

      if (eventType === "customer.subscription.updated") {
        const subStatus: SubscriptionStatus = rawData.cancel_at_period_end
          ? "non_renewing"
          : rawData.status === "past_due"
            ? "past_due"
            : rawData.status === "canceled" || rawData.status === "cancelled"
              ? "cancelled"
              : "active";

        const patch: Record<string, unknown> = {
          subscription_status: subStatus,
          last_billing_event_at: eventCreatedAt,
        };
        if (customerId) patch.bachs_customer_id = customerId;
        if (subscriptionId) patch.bachs_subscription_id = subscriptionId;
        if (currentPeriodEnd) patch.current_period_end = currentPeriodEnd;

        if (subStatus === "active") {
          if (planTier) patch.plan_tier = keepProForAdmin ? "pro" : planTier;
          patch.had_paid_plan = true;
          patch.past_due_since = null;
        } else if (subStatus === "non_renewing") {
          if (planTier) patch.plan_tier = keepProForAdmin ? "pro" : planTier;
          patch.had_paid_plan = true;
        } else if (subStatus === "past_due") {
          if (userData.subscription_status !== "past_due" || !userData.past_due_since) {
            patch.past_due_since = eventCreatedAt;
          }
        } else if (subStatus === "cancelled") {
          if (!periodStillActive && !keepProForAdmin) {
            patch.plan_tier = "free";
            patch.had_paid_plan = true;
            if (!userData.downgraded_from_paid_at) {
              patch.downgraded_from_paid_at = nowIso();
            }
          }
        }

        tx.update(userRef, patch);
        return { duplicate: false, stale: false };
      }

      if (eventType === "collection.failed") {
        const patch: Record<string, unknown> = {
          subscription_status: "past_due",
          last_billing_event_at: eventCreatedAt,
        };
        if (userData.subscription_status !== "past_due" || !userData.past_due_since) {
          patch.past_due_since = eventCreatedAt;
        }
        tx.update(userRef, patch);
        return { duplicate: false, stale: false };
      }

      if (eventType === "customer.subscription.deleted") {
        const patch: Record<string, unknown> = {
          subscription_status: "cancelled",
          last_billing_event_at: eventCreatedAt,
          had_paid_plan: true,
        };
        if (currentPeriodEnd) patch.current_period_end = currentPeriodEnd;

        if (!periodStillActive || keepProForAdmin) {
          patch.plan_tier = keepProForAdmin ? "pro" : "free";
          if (!keepProForAdmin && !userData.downgraded_from_paid_at) {
            patch.downgraded_from_paid_at = nowIso();
          }
        }
        tx.update(userRef, patch);
        return { duplicate: false, stale: false };
      }

      return { duplicate: false, stale: false };
    });

    return NextResponse.json({ received: true, ...result });
  } catch (err) {
    console.error("[POST /api/billing/bachs/webhook]", err);
    return NextResponse.json(
      { error: "Webhook processing failed" },
      { status: 500 },
    );
  }
}

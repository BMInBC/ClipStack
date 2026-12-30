import {
  getBachsProductId,
  isAdminEmail,
  isBillingEventOutOfOrder,
  type PaidPlanTier,
  PLAN_CONFIG,
  resolvePlanTierFromBachsProductId,
  type SubscriptionStatus,
} from "@clipstack/shared";
import {
  COLLECTIONS,
  normalizeDocId,
  nowIso,
} from "@clipstack/shared/firestore";
import { db } from "@/lib/db";
export { verifyBachsWebhookSignature } from "@/lib/webhook-signatures";

function getBachsApiKey(): string {
  const key = process.env.BACHS_API_KEY?.trim();
  if (!key) {
    throw new Error(
      "BACHS_API_KEY is not configured in the server environment.",
    );
  }
  return key;
}

export function getBachsApiBase(): string {
  const override = process.env.BACHS_API_BASE?.trim();
  if (override) {
    return override.replace(/\/+$/, "");
  }
  const key = process.env.BACHS_API_KEY?.trim() || "";
  if (key.startsWith("sk_sandbox_")) {
    return "https://sandbox-api.bachs.io/v1";
  }
  return "https://api.bachs.io/v1";
}

export function isBachsConfigured(): boolean {
  return Boolean(
    process.env.BACHS_API_KEY?.trim() &&
      getBachsProductId("starter") &&
      getBachsProductId("pro"),
  );
}

async function bachsFetch<T>(
  path: string,
  options: { method: "GET" | "POST" | "DELETE"; body?: Record<string, unknown> },
): Promise<T> {
  const key = getBachsApiKey();
  const base = getBachsApiBase();
  const res = await fetch(`${base}${path}`, {
    method: options.method,
    headers: {
      Authorization: `Bearer ${key}`,
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    cache: "no-store",
  });

  const payload = (await res.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;

  if (!res.ok) {
    const msg =
      (typeof payload.message === "string" && payload.message) ||
      (typeof payload.error === "string" && payload.error) ||
      (typeof (payload.error as { message?: string } | undefined)?.message ===
        "string" &&
        (payload.error as { message: string }).message) ||
      `Bachs API request failed (${res.status})`;
    throw new Error(msg);
  }

  // Some Bachs endpoints wrap the resource in `{ data: ... }`, others return it top-level
  return ((payload.data as T | undefined) ?? (payload as unknown as T));
}

export interface BachsCheckoutSession {
  id: string;
  checkout_url?: string;
  url?: string;
  status?: string;
  customer_id?: string | null;
  subscription_id?: string | null;
  current_period_end?: string | null;
  amount_total?: number | null;
  amount?: number | null;
  currency?: string | null;
  metadata?: Record<string, unknown> | null;
  product_cart?: Array<{ product_id?: string; quantity?: number }> | null;
  customer?: { id?: string; email?: string } | null;
}

export interface BachsSubscription {
  id: string;
  status?: string | null;
  current_period_end?: string | null;
  next_billing_date?: string | null;
  cancel_at_period_end?: boolean;
  customer_id?: string | null;
}

export async function getBachsSubscription(
  subscriptionId: string,
): Promise<BachsSubscription | null> {
  if (!subscriptionId.trim()) return null;
  try {
    return await bachsFetch<BachsSubscription>(
      `/subscriptions/${encodeURIComponent(subscriptionId)}`,
      { method: "GET" },
    );
  } catch (err) {
    console.warn(
      `[bachs] Failed to fetch subscription ${subscriptionId}:`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

export async function createBachsCheckoutSession(params: {
  productId: string;
  successUrl: string;
  cancelUrl: string;
  customerEmail?: string;
  metadata: Record<string, string>;
}): Promise<{ id: string; checkoutUrl: string; status: string }> {
  const session = await bachsFetch<BachsCheckoutSession>("/checkout-sessions", {
    method: "POST",
    body: {
      product_cart: [
        {
          product_id: params.productId,
          quantity: 1,
        },
      ],
      success_url: params.successUrl,
      cancel_url: params.cancelUrl,
      ...(params.customerEmail
        ? { customer: { email: params.customerEmail } }
        : {}),
      metadata: params.metadata,
    },
  });

  const checkoutUrl = session.checkout_url || session.url;
  if (!checkoutUrl) {
    throw new Error("Bachs checkout session did not return a checkout_url.");
  }

  return {
    id: session.id,
    checkoutUrl,
    status: session.status || "open",
  };
}

export async function getBachsCheckoutSession(
  checkoutId: string,
): Promise<BachsCheckoutSession> {
  return bachsFetch<BachsCheckoutSession>(
    `/checkout-sessions/${encodeURIComponent(checkoutId)}`,
    { method: "GET" },
  );
}

export async function createBachsPortalSession(
  customerId: string,
): Promise<{ url: string }> {
  const data = await bachsFetch<{ url?: string; portal_url?: string }>(
    `/customers/${encodeURIComponent(customerId)}/portal-sessions`,
    { method: "POST" },
  );
  const url = data.url || data.portal_url;
  if (!url) {
    throw new Error("Bachs customer portal session did not return a URL.");
  }
  return { url };
}

export async function cancelBachsSubscription(
  subscriptionId: string,
  cancelAtPeriodEnd = true,
): Promise<void> {
  await bachsFetch<unknown>(
    `/subscriptions/${encodeURIComponent(subscriptionId)}`,
    {
      method: "DELETE",
      body: { cancel_at_period_end: cancelAtPeriodEnd },
    },
  );
}

export function resolvePaidPlanTierFromBachsPayload(params: {
  productId?: string | null;
  metadataPlanTier?: unknown;
  amountCents?: number | null;
}): PaidPlanTier | null {
  const fromProduct = resolvePlanTierFromBachsProductId(params.productId);
  if (fromProduct) return fromProduct;

  if (
    params.metadataPlanTier === "starter" ||
    params.metadataPlanTier === "pro"
  ) {
    return params.metadataPlanTier;
  }

  if (typeof params.amountCents === "number" && params.amountCents > 0) {
    if (params.amountCents >= PLAN_CONFIG.pro.priceUsd * 100) {
      return "pro";
    }
    if (params.amountCents >= PLAN_CONFIG.starter.priceUsd * 100) {
      return "starter";
    }
  }

  return null;
}

export async function recordAndApplyBachsUpgrade(params: {
  eventKey: string;
  eventType: string;
  userId: string;
  planTier: PaidPlanTier;
  amountMinor: number | null;
  currency?: string | null;
  reference?: string | null;
  customerId?: string | null;
  subscriptionId?: string | null;
  currentPeriodEnd?: string | null;
  status?: SubscriptionStatus;
  eventCreatedAt?: string | null;
  rawPayload: unknown;
}): Promise<PaidPlanTier> {
  const docId = normalizeDocId(params.eventKey);
  const eventRef = db.collection(COLLECTIONS.billingEvents).doc(docId);
  const userRef = db.collection(COLLECTIONS.users).doc(params.userId);
  const incomingEventMs =
    typeof params.eventCreatedAt === "string" && Number.isFinite(Date.parse(params.eventCreatedAt))
      ? Date.parse(params.eventCreatedAt)
      : Date.now();
  const incomingEventIso = new Date(incomingEventMs).toISOString();

  return db.runTransaction(async (tx) => {
    const [eventSnap, userSnap] = await Promise.all([
      tx.get(eventRef),
      tx.get(userRef),
    ]);

    const userData = (userSnap.data() ?? {}) as Record<string, unknown>;
    const email = typeof userData.email === "string" ? userData.email : undefined;
    const targetTier: PaidPlanTier = isAdminEmail(email) ? "pro" : params.planTier;

    if (eventSnap.exists) {
      // Duplicate webhook delivery: never re-apply state mutation.
      return targetTier;
    }

    tx.set(eventRef, {
      id: docId,
      provider: "bachs",
      event_key: params.eventKey,
      event_type: params.eventType,
      user_id: params.userId,
      plan_tier: params.planTier,
      amount_kobo: params.amountMinor,
      currency: (params.currency || "USD").toUpperCase(),
      reference: params.reference ?? null,
      subscription_code: params.subscriptionId ?? null,
      raw_payload: params.rawPayload ?? {},
      created_at: nowIso(),
    });

    if (!userSnap.exists) {
      return targetTier;
    }

    if (
      isBillingEventOutOfOrder({
        existingLastEventAt: userData.last_billing_event_at,
        incomingEventAtMs: incomingEventMs,
      })
    ) {
      return targetTier;
    }

    const validPeriodEnd =
      typeof params.currentPeriodEnd === "string" &&
      Number.isFinite(Date.parse(params.currentPeriodEnd))
        ? new Date(Date.parse(params.currentPeriodEnd)).toISOString()
        : null;

    const patch: Record<string, unknown> = {
      plan_tier: targetTier,
      subscription_status: params.status ?? "active",
      had_paid_plan: true,
      past_due_since: null,
      last_billing_event_at: incomingEventIso,
    };

    // Never invent a synthetic +30d renewal date. Save the real provider date when present.
    // On an existing same subscription where a follow-up event omits the date, preserve it;
    // otherwise explicitly store null until the provider reports the real date.
    if (validPeriodEnd) {
      patch.current_period_end = validPeriodEnd;
    } else if (
      params.subscriptionId &&
      userData.bachs_subscription_id === params.subscriptionId &&
      typeof userData.current_period_end === "string"
    ) {
      patch.current_period_end = userData.current_period_end;
    } else {
      patch.current_period_end = null;
    }

    if (params.customerId) patch.bachs_customer_id = params.customerId;
    if (params.subscriptionId) patch.bachs_subscription_id = params.subscriptionId;

    tx.update(userRef, patch);

    return targetTier;
  });
}

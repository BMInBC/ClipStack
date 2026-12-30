import {
  isAdminEmail,
  isBillingEventOutOfOrder,
  type PaidPlanTier,
  PLAN_CONFIG,
  resolvePlanTierFromPaystackCode,
  type SubscriptionStatus,
  toPaystackSubunit,
} from "@clipstack/shared";
import {
  COLLECTIONS,
  normalizeDocId,
  nowIso,
} from "@clipstack/shared/firestore";
import { db } from "@/lib/db";
export { verifyPaystackWebhookSignature } from "@/lib/webhook-signatures";

const PAYSTACK_API_BASE = "https://api.paystack.co";

function getPaystackSecretKey(): string {
  const key = process.env.PAYSTACK_SECRET_KEY?.trim();
  if (!key) {
    throw new Error(
      "PAYSTACK_SECRET_KEY is not configured in the server environment.",
    );
  }
  return key;
}

export function isPaystackConfigured(): boolean {
  return Boolean(process.env.PAYSTACK_SECRET_KEY?.trim());
}

async function paystackFetch<T>(
  path: string,
  options: { method: "GET" | "POST"; body?: Record<string, unknown> },
): Promise<T> {
  const key = getPaystackSecretKey();
  const res = await fetch(`${PAYSTACK_API_BASE}${path}`, {
    method: options.method,
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    cache: "no-store",
  });

  const payload = (await res.json().catch(() => ({}))) as {
    status?: boolean;
    message?: string;
    data?: T;
  };

  if (!res.ok || !payload.status || !payload.data) {
    throw new Error(
      payload.message || `Paystack API request failed (${res.status})`,
    );
  }

  return payload.data;
}

export interface PaystackInitializeResult {
  authorizationUrl: string;
  accessCode: string;
  reference: string;
}

export async function initializePaystackSubscription(params: {
  email: string;
  amountKobo: number;
  planCode: string;
  callbackUrl: string;
  metadata: Record<string, unknown>;
}): Promise<PaystackInitializeResult> {
  const data = await paystackFetch<{
    authorization_url: string;
    access_code: string;
    reference: string;
  }>("/transaction/initialize", {
    method: "POST",
    body: {
      email: params.email,
      amount: params.amountKobo,
      plan: params.planCode,
      callback_url: params.callbackUrl,
      metadata: params.metadata,
    },
  });

  return {
    authorizationUrl: data.authorization_url,
    accessCode: data.access_code,
    reference: data.reference,
  };
}

export interface PaystackVerifiedTransaction {
  id: number;
  status: string;
  reference: string;
  amount: number;
  currency?: string;
  paid_at?: string;
  customer?: {
    customer_code?: string;
    email?: string;
  };
  plan?: string | null;
  plan_object?: {
    plan_code?: string;
    name?: string;
  } | null;
  subscription?: {
    subscription_code?: string;
    email_token?: string;
    next_payment_date?: string;
  } | null;
  metadata?: {
    userId?: string;
    planTier?: string;
    [key: string]: unknown;
  } | null;
}

export async function verifyPaystackTransaction(
  reference: string,
): Promise<PaystackVerifiedTransaction> {
  return paystackFetch<PaystackVerifiedTransaction>(
    `/transaction/verify/${encodeURIComponent(reference)}`,
    { method: "GET" },
  );
}

export interface PaystackSubscription {
  subscription_code?: string;
  status?: string;
  next_payment_date?: string | null;
  email_token?: string | null;
}

export async function getPaystackSubscription(
  code: string,
): Promise<PaystackSubscription | null> {
  if (!code.trim()) return null;
  try {
    return await paystackFetch<PaystackSubscription>(
      `/subscription/${encodeURIComponent(code)}`,
      { method: "GET" },
    );
  } catch (err) {
    console.warn(
      `[paystack] Failed to fetch subscription ${code}:`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

export async function disablePaystackSubscription(
  code: string,
  token: string,
): Promise<void> {
  await paystackFetch<unknown>("/subscription/disable", {
    method: "POST",
    body: { code, token },
  });
}

export function resolvePaidPlanTierFromPayload(params: {
  planCode?: string | null;
  metadataPlanTier?: unknown;
  amountKobo?: number | null;
}): PaidPlanTier | null {
  const fromCode = resolvePlanTierFromPaystackCode(params.planCode);
  if (fromCode) return fromCode;

  if (
    params.metadataPlanTier === "starter" ||
    params.metadataPlanTier === "pro"
  ) {
    return params.metadataPlanTier;
  }

  if (typeof params.amountKobo === "number" && params.amountKobo > 0) {
    if (params.amountKobo >= toPaystackSubunit(PLAN_CONFIG.pro.priceNgn)) {
      return "pro";
    }
    if (params.amountKobo >= toPaystackSubunit(PLAN_CONFIG.starter.priceNgn)) {
      return "starter";
    }
  }

  return null;
}

export async function recordAndApplyPaystackUpgrade(params: {
  eventKey: string;
  eventType: string;
  userId: string;
  planTier: PaidPlanTier;
  amountKobo: number | null;
  currency?: string | null;
  reference?: string | null;
  customerCode?: string | null;
  subscriptionCode?: string | null;
  emailToken?: string | null;
  nextPaymentDate?: string | null;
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
      provider: "paystack",
      event_key: params.eventKey,
      event_type: params.eventType,
      user_id: params.userId,
      plan_tier: params.planTier,
      amount_kobo: params.amountKobo,
      currency: params.currency || "NGN",
      reference: params.reference ?? null,
      subscription_code: params.subscriptionCode ?? null,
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
      typeof params.nextPaymentDate === "string" &&
      Number.isFinite(Date.parse(params.nextPaymentDate))
        ? new Date(Date.parse(params.nextPaymentDate)).toISOString()
        : null;

    const patch: Record<string, unknown> = {
      plan_tier: targetTier,
      subscription_status: params.status ?? "active",
      had_paid_plan: true,
      past_due_since: null,
      last_billing_event_at: incomingEventIso,
    };

    // Never invent a synthetic +30d renewal date. Save the real provider date when present.
    if (validPeriodEnd) {
      patch.current_period_end = validPeriodEnd;
    } else if (
      params.subscriptionCode &&
      userData.paystack_subscription_code === params.subscriptionCode &&
      typeof userData.current_period_end === "string"
    ) {
      patch.current_period_end = userData.current_period_end;
    } else {
      patch.current_period_end = null;
    }

    if (params.customerCode) patch.paystack_customer_code = params.customerCode;
    if (params.subscriptionCode) patch.paystack_subscription_code = params.subscriptionCode;
    if (params.emailToken) patch.paystack_email_token = params.emailToken;

    tx.update(userRef, patch);

    return targetTier;
  });
}

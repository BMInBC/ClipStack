import { createHmac, timingSafeEqual } from "node:crypto";
import {
  isAdminEmail,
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

export function verifyPaystackWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
): boolean {
  if (!signatureHeader) return false;
  const sig = signatureHeader.trim().toLowerCase();
  if (!sig) return false;

  const secrets = [
    process.env.PAYSTACK_WEBHOOK_SECRET?.trim(),
    process.env.PAYSTACK_SECRET_KEY?.trim(),
  ].filter((s): s is string => Boolean(s));

  if (secrets.length === 0) return false;

  return secrets.some((secret) => {
    const expected = createHmac("sha512", secret)
      .update(rawBody, "utf8")
      .digest("hex")
      .toLowerCase();
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(sig, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  });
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
  rawPayload: unknown;
}): Promise<PaidPlanTier> {
  const docId = normalizeDocId(params.eventKey);
  const eventRef = db.collection(COLLECTIONS.billingEvents).doc(docId);
  const userRef = db.collection(COLLECTIONS.users).doc(params.userId);

  return db.runTransaction(async (tx) => {
    const [eventSnap, userSnap] = await Promise.all([
      tx.get(eventRef),
      tx.get(userRef),
    ]);

    if (!eventSnap.exists) {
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
    }

    const userData = (userSnap.data() ?? {}) as Record<string, unknown>;
    const email = typeof userData.email === "string" ? userData.email : undefined;
    const targetTier: PaidPlanTier = isAdminEmail(email) ? "pro" : params.planTier;

    const fallbackEnd = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const patch: Record<string, unknown> = {
      plan_tier: targetTier,
      subscription_status: params.status ?? "active",
      current_period_end:
        params.nextPaymentDate ??
        (typeof userData.current_period_end === "string"
          ? userData.current_period_end
          : fallbackEnd),
    };
    if (params.customerCode) patch.paystack_customer_code = params.customerCode;
    if (params.subscriptionCode) patch.paystack_subscription_code = params.subscriptionCode;
    if (params.emailToken) patch.paystack_email_token = params.emailToken;

    if (userSnap.exists) {
      tx.update(userRef, patch);
    }

    return targetTier;
  });
}

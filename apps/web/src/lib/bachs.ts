import { createHmac, timingSafeEqual } from "node:crypto";
import {
  getBachsProductId,
  isAdminEmail,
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

/**
 * Verifies incoming Bachs webhook signatures using X-Bachs-Signature-V2
 * (`t={timestamp},v1={hex}`) or legacy X-Bachs-Signature + X-Bachs-Timestamp
 * against the raw request body with HMAC-SHA256 and 5-minute replay tolerance.
 */
export function verifyBachsWebhookSignature(params: {
  rawBody: string;
  signatureV2Header: string | null;
  legacySignatureHeader?: string | null;
  timestampHeader?: string | null;
  toleranceSec?: number;
  nowSec?: number;
}): boolean {
  const secret = process.env.BACHS_WEBHOOK_SECRET?.trim();
  if (!secret) return false;

  const tolerance = params.toleranceSec ?? 300;
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);

  let timestamp: string | null = null;
  const signatures: string[] = [];

  if (params.signatureV2Header?.trim()) {
    const parts = params.signatureV2Header
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    for (const part of parts) {
      const eqIdx = part.indexOf("=");
      if (eqIdx === -1) continue;
      const k = part.slice(0, eqIdx).trim();
      const v = part.slice(eqIdx + 1).trim();
      if (k === "t" && v) {
        timestamp = v;
      } else if (k === "v1" && v) {
        signatures.push(v.toLowerCase());
      }
    }
  } else if (
    params.legacySignatureHeader?.trim() &&
    params.timestampHeader?.trim()
  ) {
    timestamp = params.timestampHeader.trim();
    signatures.push(params.legacySignatureHeader.trim().toLowerCase());
  }

  if (!timestamp || signatures.length === 0) return false;

  const eventTime = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(eventTime)) return false;
  if (Math.abs(nowSec - eventTime) > tolerance) return false;

  const signedPayload = `${timestamp}.${params.rawBody}`;
  const expected = createHmac("sha256", secret)
    .update(signedPayload, "utf8")
    .digest("hex")
    .toLowerCase();
  const expectedBuf = Buffer.from(expected, "utf8");

  return signatures.some((sig) => {
    const sigBuf = Buffer.from(sig, "utf8");
    if (sigBuf.length !== expectedBuf.length) return false;
    return timingSafeEqual(expectedBuf, sigBuf);
  });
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
  amount_total?: number | null;
  amount?: number | null;
  currency?: string | null;
  metadata?: Record<string, unknown> | null;
  product_cart?: Array<{ product_id?: string; quantity?: number }> | null;
  customer?: { id?: string; email?: string } | null;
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
    }

    const userData = (userSnap.data() ?? {}) as Record<string, unknown>;
    const email = typeof userData.email === "string" ? userData.email : undefined;
    const targetTier: PaidPlanTier = isAdminEmail(email) ? "pro" : params.planTier;

    const fallbackEnd = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const patch: Record<string, unknown> = {
      plan_tier: targetTier,
      subscription_status: params.status ?? "active",
      current_period_end:
        params.currentPeriodEnd ??
        (typeof userData.current_period_end === "string"
          ? userData.current_period_end
          : fallbackEnd),
    };
    if (params.customerId) patch.bachs_customer_id = params.customerId;
    if (params.subscriptionId) patch.bachs_subscription_id = params.subscriptionId;

    if (userSnap.exists) {
      tx.update(userRef, patch);
    }

    return targetTier;
  });
}

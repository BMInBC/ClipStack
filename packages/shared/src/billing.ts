import { getCurrentPeriodKey, isAdminEmail } from "./plans.js";

export const DEFAULT_PAYSTACK_PLAN_CODES = {
  starter: "PLN_rwair66rymfgkjz",
  pro: "PLN_52php2nr63dy907",
} as const;

export type PaidPlanTier = "starter" | "pro";

export type SubscriptionStatus =
  | "inactive"
  | "active"
  | "non_renewing"
  | "past_due"
  | "cancelled"
  | "expired";

export const PAST_DUE_GRACE_PERIOD_DAYS = 3;
export const PAST_DUE_GRACE_PERIOD_MS =
  PAST_DUE_GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000;

export type SubscriptionAccessReason =
  | "admin"
  | "active"
  | "non_renewing_period"
  | "cancelled_period"
  | "past_due_grace"
  | "manual_grant"
  | "expired"
  | "past_due_expired"
  | "cancelled"
  | "free";

export interface SubscriptionEntitlementInput {
  planTier: string | null | undefined;
  email?: string | null;
  subscriptionStatus?: string | null;
  currentPeriodEnd?: string | null;
  pastDueSince?: string | null;
  hasProviderSubscription?: boolean;
  nowMs?: number;
}

export interface SubscriptionEntitlementResult {
  effectivePlanTier: "free" | PaidPlanTier;
  storedPlanTier: "free" | PaidPlanTier;
  status: SubscriptionStatus;
  isAdmin: boolean;
  isManualGrant: boolean;
  hasActiveSubscription: boolean;
  accessReason: SubscriptionAccessReason;
  needsDowngrade: boolean;
  downgradeReason: "expired" | "past_due_expired" | "cancelled" | null;
  accessEndsAt: string | null;
  gracePeriodEndsAt: string | null;
}

function normalizeStoredTier(raw: string | null | undefined): "free" | PaidPlanTier {
  if (raw === "pro" || raw === "starter") return raw;
  return "free";
}

export function normalizeSubscriptionStatus(
  raw: string | null | undefined,
): SubscriptionStatus {
  if (
    raw === "active" ||
    raw === "non_renewing" ||
    raw === "past_due" ||
    raw === "cancelled" ||
    raw === "expired" ||
    raw === "inactive"
  ) {
    return raw;
  }
  return "inactive";
}

function parseIsoTimestampMs(raw: string | null | undefined): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Single source of truth for subscription access across web, worker, and cleanup.
 *
 * Rules:
 * - Admin emails always retain Pro access.
 * - Active subscriptions have full access until `current_period_end` (if set).
 *   If `current_period_end` has passed without a renewal event, access expires to Free.
 * - Cancelled or non-renewing subscriptions keep paid access until `current_period_end`,
 *   then expire to Free.
 * - Past-due subscriptions keep paid access for 3 days from `past_due_since`
 *   (falling back to `current_period_end`), then expire to Free.
 * - Non-admin accounts with a stored paid `plan_tier`, `subscription_status === "inactive"`,
 *   no provider subscription, and no period end are treated as manual grants and kept
 *   intact until explicitly reviewed/revoked.
 */
export function resolveSubscriptionEntitlement(
  input: SubscriptionEntitlementInput,
): SubscriptionEntitlementResult {
  const nowMs = input.nowMs ?? Date.now();
  const storedPlanTier = normalizeStoredTier(input.planTier);
  const status = normalizeSubscriptionStatus(input.subscriptionStatus);
  const isAdmin = isAdminEmail(input.email);
  const hasProviderSub = Boolean(input.hasProviderSubscription);
  const periodEndMs = parseIsoTimestampMs(input.currentPeriodEnd);
  const periodEndIso = periodEndMs !== null ? new Date(periodEndMs).toISOString() : null;
  const pastDueSinceMs = parseIsoTimestampMs(input.pastDueSince);

  const periodStillValid = periodEndMs !== null && nowMs < periodEndMs;
  const periodExpired = periodEndMs !== null && nowMs >= periodEndMs;

  if (isAdmin) {
    return {
      effectivePlanTier: "pro",
      storedPlanTier,
      status,
      isAdmin: true,
      isManualGrant: false,
      hasActiveSubscription: hasProviderSub && status === "active" && !periodExpired,
      accessReason: "admin",
      needsDowngrade: false,
      downgradeReason: null,
      accessEndsAt: periodEndIso,
      gracePeriodEndsAt: null,
    };
  }

  if (storedPlanTier === "free") {
    return {
      effectivePlanTier: "free",
      storedPlanTier: "free",
      status,
      isAdmin: false,
      isManualGrant: false,
      hasActiveSubscription: false,
      accessReason:
        status === "expired"
          ? "expired"
          : status === "cancelled"
            ? "cancelled"
            : status === "past_due"
              ? "past_due_expired"
              : "free",
      needsDowngrade: false,
      downgradeReason: null,
      accessEndsAt: periodEndIso,
      gracePeriodEndsAt: null,
    };
  }

  if (status === "active") {
    if (periodExpired) {
      return {
        effectivePlanTier: "free",
        storedPlanTier,
        status,
        isAdmin: false,
        isManualGrant: false,
        hasActiveSubscription: false,
        accessReason: "expired",
        needsDowngrade: true,
        downgradeReason: "expired",
        accessEndsAt: periodEndIso,
        gracePeriodEndsAt: null,
      };
    }
    return {
      effectivePlanTier: storedPlanTier,
      storedPlanTier,
      status,
      isAdmin: false,
      isManualGrant: false,
      hasActiveSubscription: hasProviderSub,
      accessReason: "active",
      needsDowngrade: false,
      downgradeReason: null,
      accessEndsAt: periodEndIso,
      gracePeriodEndsAt: null,
    };
  }

  if (status === "non_renewing" || status === "cancelled") {
    if (periodStillValid) {
      return {
        effectivePlanTier: storedPlanTier,
        storedPlanTier,
        status,
        isAdmin: false,
        isManualGrant: false,
        hasActiveSubscription: false,
        accessReason:
          status === "non_renewing" ? "non_renewing_period" : "cancelled_period",
        needsDowngrade: false,
        downgradeReason: null,
        accessEndsAt: periodEndIso,
        gracePeriodEndsAt: null,
      };
    }
    return {
      effectivePlanTier: "free",
      storedPlanTier,
      status,
      isAdmin: false,
      isManualGrant: false,
      hasActiveSubscription: false,
      accessReason: status === "cancelled" ? "cancelled" : "expired",
      needsDowngrade: true,
      downgradeReason: status === "cancelled" ? "cancelled" : "expired",
      accessEndsAt: periodEndIso,
      gracePeriodEndsAt: null,
    };
  }

  if (status === "past_due") {
    const graceAnchorMs = pastDueSinceMs ?? periodEndMs;
    if (graceAnchorMs !== null) {
      const graceEndsMs = graceAnchorMs + PAST_DUE_GRACE_PERIOD_MS;
      const graceEndsIso = new Date(graceEndsMs).toISOString();
      if (nowMs < graceEndsMs) {
        return {
          effectivePlanTier: storedPlanTier,
          storedPlanTier,
          status,
          isAdmin: false,
          isManualGrant: false,
          hasActiveSubscription: false,
          accessReason: "past_due_grace",
          needsDowngrade: false,
          downgradeReason: null,
          accessEndsAt: graceEndsIso,
          gracePeriodEndsAt: graceEndsIso,
        };
      }
      return {
        effectivePlanTier: "free",
        storedPlanTier,
        status,
        isAdmin: false,
        isManualGrant: false,
        hasActiveSubscription: false,
        accessReason: "past_due_expired",
        needsDowngrade: true,
        downgradeReason: "past_due_expired",
        accessEndsAt: graceEndsIso,
        gracePeriodEndsAt: graceEndsIso,
      };
    }
    return {
      effectivePlanTier: "free",
      storedPlanTier,
      status,
      isAdmin: false,
      isManualGrant: false,
      hasActiveSubscription: false,
      accessReason: "past_due_expired",
      needsDowngrade: true,
      downgradeReason: "past_due_expired",
      accessEndsAt: null,
      gracePeriodEndsAt: null,
    };
  }

  if (status === "expired") {
    return {
      effectivePlanTier: "free",
      storedPlanTier,
      status,
      isAdmin: false,
      isManualGrant: false,
      hasActiveSubscription: false,
      accessReason: "expired",
      needsDowngrade: true,
      downgradeReason: "expired",
      accessEndsAt: periodEndIso,
      gracePeriodEndsAt: null,
    };
  }

  // status === "inactive" with stored paid plan_tier
  if (periodExpired || hasProviderSub) {
    if (periodStillValid) {
      return {
        effectivePlanTier: storedPlanTier,
        storedPlanTier,
        status,
        isAdmin: false,
        isManualGrant: false,
        hasActiveSubscription: false,
        accessReason: "cancelled_period",
        needsDowngrade: false,
        downgradeReason: null,
        accessEndsAt: periodEndIso,
        gracePeriodEndsAt: null,
      };
    }
    return {
      effectivePlanTier: "free",
      storedPlanTier,
      status,
      isAdmin: false,
      isManualGrant: false,
      hasActiveSubscription: false,
      accessReason: "expired",
      needsDowngrade: true,
      downgradeReason: "expired",
      accessEndsAt: periodEndIso,
      gracePeriodEndsAt: null,
    };
  }

  // Non-admin manual grant (no provider subscription, no expiry date, inactive status).
  // Kept intact so manually granted accounts are reviewed explicitly before downgrading.
  return {
    effectivePlanTier: storedPlanTier,
    storedPlanTier,
    status,
    isAdmin: false,
    isManualGrant: true,
    hasActiveSubscription: false,
    accessReason: "manual_grant",
    needsDowngrade: false,
    downgradeReason: null,
    accessEndsAt: null,
    gracePeriodEndsAt: null,
  };
}

export function buildUserEntitlementInput(
  userData: Record<string, unknown> | null | undefined,
  nowMs?: number,
): SubscriptionEntitlementInput {
  const u = userData ?? {};
  return {
    planTier: typeof u.plan_tier === "string" ? u.plan_tier : "free",
    email: typeof u.email === "string" ? u.email : null,
    subscriptionStatus:
      typeof u.subscription_status === "string" ? u.subscription_status : "inactive",
    currentPeriodEnd:
      typeof u.current_period_end === "string" ? u.current_period_end : null,
    pastDueSince: typeof u.past_due_since === "string" ? u.past_due_since : null,
    hasProviderSubscription: Boolean(
      u.bachs_subscription_id || u.paystack_subscription_code,
    ),
    nowMs,
  };
}

export function resolveUserSubscriptionEntitlement(
  userData: Record<string, unknown> | null | undefined,
  nowMs?: number,
): SubscriptionEntitlementResult {
  return resolveSubscriptionEntitlement(buildUserEntitlementInput(userData, nowMs));
}

export function isBillingEventOutOfOrder(params: {
  existingLastEventAt: unknown;
  incomingEventAtMs: number | null;
}): boolean {
  if (params.incomingEventAtMs === null || !Number.isFinite(params.incomingEventAtMs)) {
    return false;
  }
  const existingMs = parseIsoTimestampMs(
    typeof params.existingLastEventAt === "string"
      ? params.existingLastEventAt
      : null,
  );
  if (existingMs === null) return false;
  return params.incomingEventAtMs < existingMs;
}

/**
 * Protects projects and exports from Free-tier retention cleanup whenever the
 * project belongs to a user who previously had a paid plan (even after lapsing).
 */
export function isProjectProtectedFromFreeCleanup(params: {
  projectCreatedAt: string | null | undefined;
  billingOwner: Record<string, unknown> | null | undefined;
  hasPriorPaidEvent?: boolean;
}): boolean {
  const owner = params.billingOwner ?? {};
  const downgradedAtMs = parseIsoTimestampMs(
    typeof owner.downgraded_from_paid_at === "string"
      ? owner.downgraded_from_paid_at
      : null,
  );
  const createdMs = parseIsoTimestampMs(params.projectCreatedAt);

  if (downgradedAtMs !== null) {
    if (createdMs === null || createdMs <= downgradedAtMs) {
      return true;
    }
  }

  if (
    owner.had_paid_plan === true ||
    owner.bachs_subscription_id ||
    owner.paystack_subscription_code ||
    owner.bachs_customer_id ||
    owner.paystack_customer_code ||
    params.hasPriorPaidEvent
  ) {
    // If we know they paid previously and have no explicit post-downgrade cutoff,
    // fail safe and keep all their projects and exports.
    if (downgradedAtMs === null) {
      return true;
    }
  }

  return false;
}

function readEnvString(key: string): string | undefined {
  if (typeof process === "undefined" || !process.env) return undefined;
  const val = process.env[key];
  return typeof val === "string" && val.trim().length > 0
    ? val.trim()
    : undefined;
}

export function getPaystackPlanCode(tier: PaidPlanTier): string {
  if (tier === "starter") {
    return (
      readEnvString("PAYSTACK_PLAN_STARTER") ??
      DEFAULT_PAYSTACK_PLAN_CODES.starter
    );
  }
  return readEnvString("PAYSTACK_PLAN_PRO") ?? DEFAULT_PAYSTACK_PLAN_CODES.pro;
}

export function resolvePlanTierFromPaystackCode(
  planCode: string | null | undefined,
): PaidPlanTier | null {
  if (!planCode) return null;
  const cleaned = planCode.trim();
  if (!cleaned) return null;

  const starterEnv = readEnvString("PAYSTACK_PLAN_STARTER");
  const proEnv = readEnvString("PAYSTACK_PLAN_PRO");

  if (cleaned === starterEnv || cleaned === DEFAULT_PAYSTACK_PLAN_CODES.starter) {
    return "starter";
  }
  if (cleaned === proEnv || cleaned === DEFAULT_PAYSTACK_PLAN_CODES.pro) {
    return "pro";
  }
  return null;
}

export function toPaystackSubunit(amountMajor: number): number {
  if (!Number.isFinite(amountMajor) || amountMajor <= 0) return 0;
  return Math.max(0, Math.round(amountMajor * 100));
}

export function formatNgn(amountNgn: number): string {
  const safe = Number.isFinite(amountNgn) ? Math.round(amountNgn) : 0;
  return `₦${safe.toLocaleString("en-NG")}`;
}

export function formatUsd(amountUsd: number): string {
  const safe = Number.isFinite(amountUsd) ? Number(amountUsd) : 0;
  const isWhole = Math.abs(safe - Math.round(safe)) < 0.005;
  return `$${safe.toLocaleString("en-US", {
    minimumFractionDigits: isWhole ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

export function getBachsProductId(tier: PaidPlanTier): string | null {
  if (tier === "starter") {
    return readEnvString("BACHS_PRODUCT_STARTER") ?? null;
  }
  return readEnvString("BACHS_PRODUCT_PRO") ?? null;
}

export function resolvePlanTierFromBachsProductId(
  productId: string | null | undefined,
): PaidPlanTier | null {
  if (!productId) return null;
  const cleaned = productId.trim();
  if (!cleaned) return null;

  const starterEnv = readEnvString("BACHS_PRODUCT_STARTER");
  const proEnv = readEnvString("BACHS_PRODUCT_PRO");

  if (starterEnv && cleaned === starterEnv) return "starter";
  if (proEnv && cleaned === proEnv) return "pro";
  return null;
}

/**
 * Resolves the active credit billing period key for a billing owner:
 * - Paid provider subscriptions (Starter / Pro with `current_period_end`) reset
 *   on the subscription's own billing cycle (`sub_YYYY-MM-DD` keyed by `current_period_end`).
 * - Free, admin, and manual-grant accounts without a provider billing period
 *   stay on the calendar month (`YYYY-MM`).
 */
export function resolveCreditPeriodKey(
  ownerRow: Record<string, unknown> | null | undefined,
  now: Date = new Date(),
): string {
  const nowMs = now.getTime();
  if (!ownerRow) return getCurrentPeriodKey(now);

  const entitlement = resolveUserSubscriptionEntitlement(ownerRow, nowMs);
  if (
    !entitlement.isAdmin &&
    !entitlement.isManualGrant &&
    entitlement.effectivePlanTier !== "free" &&
    entitlement.hasActiveSubscription
  ) {
    const endRaw =
      typeof ownerRow.current_period_end === "string"
        ? ownerRow.current_period_end
        : entitlement.accessEndsAt;
    const endMs = parseIsoTimestampMs(endRaw);
    if (endMs !== null && nowMs < endMs) {
      const endDate = new Date(endMs).toISOString().slice(0, 10);
      return `sub_${endDate}`;
    }
  }

  return getCurrentPeriodKey(now);
}

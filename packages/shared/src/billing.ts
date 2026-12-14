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
  | "cancelled";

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

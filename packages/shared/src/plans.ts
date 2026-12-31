export type PlanTier = "free" | "starter" | "pro";

export type ExportResolution = "720p" | "1080p" | "4k";

export type AspectRatio = "9:16" | "1:1" | "16:9";

export type TeamRole = "owner" | "editor" | "viewer";

export type PlanFeatureKey =
  | "commercial_use"
  | "export_1080p"
  | "export_4k"
  | "virality_score"
  | "packaging_tool"
  | "team_workspace"
  | "brand_kits"
  | "extra_aspect_ratios"
  | "moving_subject_tracking"
  | "link_import";

export interface PlanDefinition {
  id: PlanTier;
  label: string;
  monthlyCredits: number;
  baseSeats: number;
  maxExportResolution: ExportResolution;
  allowedResolutions: readonly ExportResolution[];
  allowedAspectRatios: readonly AspectRatio[];
  priceUsd: number;
  priceNgn: number;
  mediaRetentionDays: number | null;
  maxImportFileSizeBytes: number;
  commercialUse: boolean;
  watermark: false;
  features: Record<PlanFeatureKey, boolean>;
}

export const EXTRA_SEAT_CONFIG = {
  seats: 1,
  monthlyCredits: 150,
  priceUsd: 6,
  priceNgn: 8400,
} as const;

function readPositiveIntEnv(key: string, fallback: number): number {
  const raw =
    typeof process !== "undefined" && process.env ? process.env[key] : undefined;
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function getCreditsConfig() {
  return {
    secondsPerCredit: readPositiveIntEnv("CREDITS_SECONDS_PER_CREDIT", 60),
    dailyExportFairUseCap: readPositiveIntEnv("DAILY_EXPORT_FAIR_USE_CAP", 30),
    daily4kExportFairUseCap: readPositiveIntEnv("DAILY_4K_EXPORT_FAIR_USE_CAP", 10),
    packagingMaxRegenerationsPerClip: readPositiveIntEnv("PACKAGING_MAX_REGENS", 5),
  };
}

export const CREDITS_CONFIG = getCreditsConfig();

export const PLAN_CONFIG: Record<PlanTier, PlanDefinition> = {
  free: {
    id: "free",
    label: "Free",
    monthlyCredits: 30,
    baseSeats: 1,
    maxExportResolution: "720p",
    allowedResolutions: ["720p"],
    allowedAspectRatios: ["9:16"],
    priceUsd: 0,
    priceNgn: 0,
    mediaRetentionDays: 30,
    maxImportFileSizeBytes: readPositiveIntEnv(
      "MAX_IMPORT_BYTES_FREE",
      1024 * 1024 * 1024,
    ),
    commercialUse: false,
    watermark: false,
    features: {
      commercial_use: false,
      export_1080p: false,
      export_4k: false,
      virality_score: false,
      packaging_tool: false,
      team_workspace: false,
      brand_kits: false,
      extra_aspect_ratios: false,
      moving_subject_tracking: false,
      link_import: false,
    },
  },
  starter: {
    id: "starter",
    label: "Starter",
    monthlyCredits: 300,
    baseSeats: 2,
    maxExportResolution: "1080p",
    allowedResolutions: ["720p", "1080p"],
    allowedAspectRatios: ["9:16", "1:1", "16:9"],
    priceUsd: 12,
    priceNgn: 16800,
    mediaRetentionDays: null,
    maxImportFileSizeBytes: readPositiveIntEnv(
      "MAX_IMPORT_BYTES_STARTER",
      4 * 1024 * 1024 * 1024,
    ),
    commercialUse: true,
    watermark: false,
    features: {
      commercial_use: true,
      export_1080p: true,
      export_4k: false,
      virality_score: true,
      packaging_tool: true,
      team_workspace: true,
      brand_kits: true,
      extra_aspect_ratios: true,
      moving_subject_tracking: false,
      link_import: true,
    },
  },
  pro: {
    id: "pro",
    label: "Pro",
    monthlyCredits: 600,
    baseSeats: 5,
    maxExportResolution: "4k",
    allowedResolutions: ["720p", "1080p", "4k"],
    allowedAspectRatios: ["9:16", "1:1", "16:9"],
    priceUsd: 24,
    priceNgn: 33600,
    mediaRetentionDays: null,
    maxImportFileSizeBytes: readPositiveIntEnv(
      "MAX_IMPORT_BYTES_PRO",
      10 * 1024 * 1024 * 1024,
    ),
    commercialUse: true,
    watermark: false,
    features: {
      commercial_use: true,
      export_1080p: true,
      export_4k: true,
      virality_score: true,
      packaging_tool: true,
      team_workspace: true,
      brand_kits: true,
      extra_aspect_ratios: true,
      moving_subject_tracking: true,
      link_import: true,
    },
  },
};

export function normalizePlanTier(raw: string | null | undefined): PlanTier {
  if (raw === "pro" || raw === "starter" || raw === "free") {
    return raw;
  }
  return "free";
}

export const DEFAULT_ADMIN_EMAILS = [
  "fawazadekanmi19@gmail.com",
  "fawazadekanmbi19@gmail.com",
] as const;

export function isAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  if (
    DEFAULT_ADMIN_EMAILS.some((admin) => admin.toLowerCase() === normalized)
  ) {
    return true;
  }
  const extraRaw =
    typeof process !== "undefined" && process.env
      ? process.env.ADMIN_EMAILS
      : undefined;
  if (!extraRaw) return false;
  return extraRaw
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
    .includes(normalized);
}

export function resolveEffectivePlanTier(
  rawTier: string | null | undefined,
  email?: string | null,
): PlanTier {
  if (isAdminEmail(email)) {
    return "pro";
  }
  return normalizePlanTier(rawTier);
}

export function getPlanConfig(tier: PlanTier | string | null | undefined): PlanDefinition {
  return PLAN_CONFIG[normalizePlanTier(tier)];
}

export function getEffectiveSeatCap(
  tier: PlanTier | string | null | undefined,
  extraSeats = 0,
): number {
  const cfg = getPlanConfig(tier);
  const safeExtra = Math.max(0, Math.floor(Number.isFinite(extraSeats) ? extraSeats : 0));
  return cfg.baseSeats + safeExtra * EXTRA_SEAT_CONFIG.seats;
}

export function getEffectiveMonthlyCredits(
  tier: PlanTier | string | null | undefined,
  extraSeats = 0,
): number {
  const cfg = getPlanConfig(tier);
  const safeExtra = Math.max(0, Math.floor(Number.isFinite(extraSeats) ? extraSeats : 0));
  return cfg.monthlyCredits + safeExtra * EXTRA_SEAT_CONFIG.monthlyCredits;
}

export function calculateVideoCredits(
  durationSec: number,
  secondsPerCredit = getCreditsConfig().secondsPerCredit,
): number {
  const safeDuration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 1;
  const safeUnit = Number.isFinite(secondsPerCredit) && secondsPerCredit > 0 ? secondsPerCredit : 60;
  return Math.max(1, Math.ceil(safeDuration / safeUnit));
}

export function getCurrentPeriodKey(now = new Date()): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

export function hasPlanFeature(
  tier: PlanTier | string | null | undefined,
  feature: PlanFeatureKey,
): boolean {
  return getPlanConfig(tier).features[feature] === true;
}

export function canUseExportResolution(
  tier: PlanTier | string | null | undefined,
  resolution: ExportResolution,
): boolean {
  return getPlanConfig(tier).allowedResolutions.includes(resolution);
}

export function canUseAspectRatio(
  tier: PlanTier | string | null | undefined,
  aspectRatio: AspectRatio,
): boolean {
  return getPlanConfig(tier).allowedAspectRatios.includes(aspectRatio);
}

export function getResolutionDimensions(
  aspectRatio: AspectRatio,
  resolution: ExportResolution,
): { width: number; height: number } {
  const table: Record<AspectRatio, Record<ExportResolution, { width: number; height: number }>> = {
    "9:16": {
      "720p": { width: 720, height: 1280 },
      "1080p": { width: 1080, height: 1920 },
      "4k": { width: 2160, height: 3840 },
    },
    "1:1": {
      "720p": { width: 720, height: 720 },
      "1080p": { width: 1080, height: 1080 },
      "4k": { width: 2160, height: 2160 },
    },
    "16:9": {
      "720p": { width: 1280, height: 720 },
      "1080p": { width: 1920, height: 1080 },
      "4k": { width: 3840, height: 2160 },
    },
  };
  return table[aspectRatio][resolution];
}

export interface MemberCapAvailability {
  hasCap: boolean;
  limit: number | null;
  used: number;
  remainingCap: number | null;
  poolRemaining: number;
  /** Lower of remaining cap and shared pool remainder (or pool remainder if uncapped). */
  available: number;
  /** True when the member has a cap and the shared pool remainder is strictly tighter than their cap remainder. */
  limitedByPool: boolean;
}

export function computeMemberCapAvailability(input: {
  poolRemaining: number;
  memberMonthlyCap?: number | null;
  memberUsed?: number;
}): MemberCapAvailability {
  const poolRemaining = Math.max(0, Math.floor(input.poolRemaining || 0));
  const hasCap =
    input.memberMonthlyCap !== undefined &&
    input.memberMonthlyCap !== null &&
    Number.isFinite(input.memberMonthlyCap) &&
    input.memberMonthlyCap >= 0;
  const limit = hasCap ? Math.floor(input.memberMonthlyCap!) : null;
  const used = Math.max(0, Math.floor(input.memberUsed || 0));
  const remainingCap = limit !== null ? Math.max(0, limit - used) : null;
  const available =
    remainingCap !== null ? Math.min(remainingCap, poolRemaining) : poolRemaining;
  const limitedByPool = remainingCap !== null && poolRemaining < remainingCap;

  return {
    hasCap,
    limit,
    used,
    remainingCap,
    poolRemaining,
    available,
    limitedByPool,
  };
}

export function formatMemberCapSummary(info: {
  limit: number;
  used: number;
  available: number;
}): string {
  return `Your limit: ${info.limit}. Used: ${info.used}. You can use: ${info.available}`;
}

export interface CreditCheckInput {
  planTier: PlanTier | string | null | undefined;
  extraSeats?: number;
  usedCreditsInPeriod: number;
  requiredCredits: number;
  alreadyCharged?: boolean;
  memberMonthlyCap?: number | null;
  memberUsedInPeriod?: number;
}

export interface CreditCheckResult {
  allowed: boolean;
  chargeAmount: number;
  remainingCredits: number;
  poolTotal: number;
  reason?: string;
}

export function evaluateCreditCheck(input: CreditCheckInput): CreditCheckResult {
  const tier = normalizePlanTier(input.planTier);
  const poolTotal = getEffectiveMonthlyCredits(tier, input.extraSeats ?? 0);
  const used = Math.max(0, Math.floor(input.usedCreditsInPeriod || 0));
  const remainingCredits = Math.max(0, poolTotal - used);

  if (input.alreadyCharged) {
    return {
      allowed: true,
      chargeAmount: 0,
      remainingCredits,
      poolTotal,
    };
  }

  const required = Math.max(1, Math.floor(input.requiredCredits || 0));
  const capInfo = computeMemberCapAvailability({
    poolRemaining: remainingCredits,
    memberMonthlyCap: input.memberMonthlyCap,
    memberUsed: input.memberUsedInPeriod,
  });

  if (capInfo.hasCap && capInfo.limit !== null && capInfo.used + required > capInfo.limit) {
    const summaryText = formatMemberCapSummary({
      limit: capInfo.limit,
      used: capInfo.used,
      available: capInfo.available,
    });
    return {
      allowed: false,
      chargeAmount: 0,
      remainingCredits,
      poolTotal,
      reason: `This video needs ${required} credit(s). ${summaryText}.`,
    };
  }

  if (used + required > poolTotal) {
    if (capInfo.hasCap && capInfo.limit !== null) {
      const summaryText = formatMemberCapSummary({
        limit: capInfo.limit,
        used: capInfo.used,
        available: capInfo.available,
      });
      return {
        allowed: false,
        chargeAmount: 0,
        remainingCredits,
        poolTotal,
        reason: `This video needs ${required} credit(s), more than the shared pool has left. ${summaryText}.`,
      };
    }
    return {
      allowed: false,
      chargeAmount: 0,
      remainingCredits,
      poolTotal,
      reason: `Insufficient monthly credits on ${getPlanConfig(tier).label} plan: needs ${required} credit(s), but only ${remainingCredits} of ${poolTotal} remaining this month.`,
    };
  }

  return {
    allowed: true,
    chargeAmount: required,
    remainingCredits: remainingCredits - required,
    poolTotal,
  };
}

export interface SeatCapCheckInput {
  planTier: PlanTier | string | null | undefined;
  extraSeats?: number;
  currentSeatsUsed: number;
}

export interface SeatCapCheckResult {
  allowed: boolean;
  seatCap: number;
  usedSeats: number;
  reason?: string;
}

export function evaluateSeatCap(input: SeatCapCheckInput): SeatCapCheckResult {
  const tier = normalizePlanTier(input.planTier);
  const seatCap = getEffectiveSeatCap(tier, input.extraSeats ?? 0);
  const usedSeats = Math.max(0, Math.floor(input.currentSeatsUsed || 0));

  if (usedSeats >= seatCap) {
    return {
      allowed: false,
      seatCap,
      usedSeats,
      reason: `Seat cap reached (${usedSeats}/${seatCap} seats used on ${getPlanConfig(tier).label} plan).`,
    };
  }

  return {
    allowed: true,
    seatCap,
    usedSeats,
  };
}

export interface DailyExportCapInput {
  planTier: PlanTier | string | null | undefined;
  resolution: ExportResolution;
  exportsTodayTotal: number;
  exportsToday4k: number;
  maxDailyTotal?: number;
  maxDaily4k?: number;
}

export interface DailyExportCapResult {
  allowed: boolean;
  reason?: string;
}

export function evaluateDailyExportCap(
  input: DailyExportCapInput,
): DailyExportCapResult {
  const tier = normalizePlanTier(input.planTier);
  const cfg = getPlanConfig(tier);

  if (!canUseExportResolution(tier, input.resolution)) {
    return {
      allowed: false,
      reason: `${input.resolution.toUpperCase()} export is not available on the ${cfg.label} plan (max ${cfg.maxExportResolution.toUpperCase()}).`,
    };
  }

  const defaults = getCreditsConfig();
  const maxTotal = input.maxDailyTotal ?? defaults.dailyExportFairUseCap;
  const max4k = input.maxDaily4k ?? defaults.daily4kExportFairUseCap;

  if (input.resolution === "4k" && input.exportsToday4k >= max4k) {
    return {
      allowed: false,
      reason: `Daily 4K export fair-use limit reached (${max4k}/day). Try again tomorrow or export at 1080p.`,
    };
  }

  if (input.exportsTodayTotal >= maxTotal) {
    return {
      allowed: false,
      reason: `Daily export fair-use limit reached (${maxTotal}/day). Please wait until the daily window resets.`,
    };
  }

  return { allowed: true };
}

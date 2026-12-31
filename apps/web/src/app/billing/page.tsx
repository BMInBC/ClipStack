"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Icon } from "@iconify/react";
import {
  EXTRA_SEAT_CONFIG,
  formatNgn,
  formatUsd,
  type PaidPlanTier,
  PLAN_CONFIG,
  type PlanTier,
  type SubscriptionAccessReason,
  type SubscriptionStatus,
} from "@clipstack/shared";
import { useAuth } from "@/components/AuthProvider";
import { StudioNav } from "@/components/StudioNav";

interface BillingStatusResponse {
  bachsConfigured: boolean;
  provider: "bachs" | "paystack";
  creditsConfig: {
    secondsPerCredit: number;
    dailyExportFairUseCap: number;
    daily4kExportFairUseCap: number;
  };
  subscription: {
    planTier: PlanTier;
    personalPlanTier: PlanTier;
    status: SubscriptionStatus;
    isAdmin: boolean;
    isManualGrant: boolean;
    hasActiveSubscription: boolean;
    accessReason: SubscriptionAccessReason;
    accessEndsAt: string | null;
    gracePeriodEndsAt: string | null;
    currentPeriodEnd: string | null;
    pastDueSince: string | null;
    hasSubscription: boolean;
    hasPortal: boolean;
    canCancel: boolean;
  };
  planSummary: {
    planTier: PlanTier;
    monthlyCreditsTotal: number;
    usedCreditsThisMonth: number;
    remainingCredits: number;
    seatCap: number;
    periodKey?: string;
  };
  history: Array<{
    id: string;
    provider?: string | null;
    event_type: string;
    plan_tier: string | null;
    amount_kobo: number | null;
    currency: string | null;
    reference: string | null;
    created_at: string;
  }>;
}

interface PlanFeatureItem {
  label: string;
  included: boolean;
}

function formatHistoryAmount(amountMinor: number, currency?: string | null): string {
  const cur = (currency || "USD").toUpperCase();
  const major = amountMinor / 100;
  if (cur === "NGN") return formatNgn(major);
  if (cur === "USD") return formatUsd(major);
  return `${cur} ${major.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatShortDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function formatFileSizeGb(bytes: number): string {
  const gb = bytes / (1024 * 1024 * 1024);
  return Number.isInteger(gb) ? `${gb} GB` : `${gb.toFixed(1)} GB`;
}

function getStatusBadge(sub: BillingStatusResponse["subscription"]): {
  label: string;
  className: string;
} {
  if (sub.isAdmin) {
    return {
      label: "Admin access",
      className:
        "bg-[#f2503f]/15 text-[#c83424] border border-[#f2503f]/30 dark:bg-[#f2503f]/20 dark:text-[#ff8f82]",
    };
  }
  if (sub.isManualGrant) {
    return {
      label: "Manual access",
      className:
        "bg-indigo-500/10 text-indigo-700 border border-indigo-500/25 dark:bg-indigo-500/20 dark:text-indigo-200",
    };
  }
  switch (sub.accessReason) {
    case "active":
      return {
        label: "Active",
        className:
          "bg-emerald-500/10 text-emerald-800 border border-emerald-500/25 dark:bg-emerald-500/20 dark:text-emerald-200",
      };
    case "non_renewing_period":
      return {
        label: "Cancels at period end",
        className:
          "bg-amber-500/10 text-amber-900 border border-amber-500/30 dark:bg-amber-500/20 dark:text-amber-200",
      };
    case "cancelled_period":
      return {
        label: "Cancelled (active until period end)",
        className:
          "bg-amber-500/10 text-amber-900 border border-amber-500/30 dark:bg-amber-500/20 dark:text-amber-200",
      };
    case "past_due_grace":
      return {
        label: "Past due (grace period)",
        className:
          "bg-red-500/10 text-red-700 border border-red-500/25 dark:bg-red-500/20 dark:text-red-200",
      };
    case "past_due_expired":
      return {
        label: "Past due",
        className:
          "bg-red-500/10 text-red-700 border border-red-500/25 dark:bg-red-500/20 dark:text-red-200",
      };
    case "expired":
      return {
        label: "Expired",
        className:
          "bg-black/5 text-[#6f6f6d] border border-black/10 dark:bg-white/10 dark:text-zinc-300 dark:border-white/15",
      };
    case "cancelled":
      return {
        label: "Cancelled",
        className:
          "bg-black/5 text-[#6f6f6d] border border-black/10 dark:bg-white/10 dark:text-zinc-300 dark:border-white/15",
      };
    default:
      return {
        label: "Free",
        className:
          "bg-black/5 text-[#6f6f6d] border border-black/10 dark:bg-white/10 dark:text-zinc-300 dark:border-white/15",
      };
  }
}

function getScheduleLine(sub: BillingStatusResponse["subscription"]): string {
  const periodEndFormatted = formatShortDate(sub.currentPeriodEnd);
  const accessEndFormatted = formatShortDate(sub.accessEndsAt);
  const graceEndFormatted = formatShortDate(sub.gracePeriodEndsAt);

  if (sub.isAdmin) {
    return sub.hasActiveSubscription && periodEndFormatted
      ? `Admin access enabled • Linked subscription renews ${periodEndFormatted}`
      : "Pro features are included for your admin account. No active billing subscription.";
  }
  if (sub.isManualGrant) {
    return "Access was granted manually. No active recurring billing subscription.";
  }
  if (sub.accessReason === "active") {
    return periodEndFormatted
      ? `Renews on ${periodEndFormatted}`
      : "Active subscription (renewal date not yet reported by payment provider)";
  }
  if (sub.accessReason === "non_renewing_period" || sub.accessReason === "cancelled_period") {
    return accessEndFormatted
      ? `Auto-renewal is off • Access ends on ${accessEndFormatted}, then moves to Free`
      : "Auto-renewal is off";
  }
  if (sub.accessReason === "past_due_grace") {
    return graceEndFormatted
      ? `Payment failed • 3-day grace period ends on ${graceEndFormatted}, then moves to Free`
      : "Payment failed • 3-day grace period active";
  }
  if (sub.accessReason === "past_due_expired") {
    return "Payment failed and the 3-day grace period ended. Existing projects and exports stay saved.";
  }
  if (sub.accessReason === "expired") {
    return periodEndFormatted
      ? `Subscription expired on ${periodEndFormatted}. Existing projects and exports stay saved.`
      : "Subscription expired. Existing projects and exports stay saved.";
  }
  if (sub.accessReason === "cancelled") {
    return "Subscription cancelled. Existing projects and exports stay saved.";
  }
  return "No active billing subscription";
}

function buildPlanChecklist(tier: PlanTier): PlanFeatureItem[] {
  const cfg = PLAN_CONFIG[tier];
  const items: PlanFeatureItem[] = [
    {
      label:
        tier === "free"
          ? `${cfg.monthlyCredits} credits/month`
          : `${cfg.monthlyCredits} shared credits/month`,
      included: true,
    },
    {
      label:
        cfg.baseSeats === 1
          ? "1 seat"
          : `${cfg.baseSeats} team seats`,
      included: true,
    },
    {
      label: `Up to ${cfg.maxExportResolution.toUpperCase()} exports (no watermark)`,
      included: true,
    },
    {
      label:
        cfg.allowedAspectRatios.length === 1
          ? `${cfg.allowedAspectRatios[0]} aspect ratio`
          : `${cfg.allowedAspectRatios.join(", ")} aspect ratios`,
      included: true,
    },
    {
      label: `Up to ${formatFileSizeGb(cfg.maxImportFileSizeBytes)} file uploads`,
      included: true,
    },
    {
      label:
        cfg.mediaRetentionDays !== null
          ? `${cfg.mediaRetentionDays}-day project retention`
          : "No automatic media expiry",
      included: true,
    },
    { label: "Commercial use rights", included: cfg.features.commercial_use },
    {
      label: "Brand Kits & Social Packaging",
      included: cfg.features.brand_kits && cfg.features.packaging_tool,
    },
    {
      label: "Virality score estimates",
      included: cfg.features.virality_score,
    },
    { label: "Paste-link import", included: cfg.features.link_import },
    {
      label: "Moving-subject tracking (0 extra credits)",
      included: cfg.features.moving_subject_tracking,
    },
  ];
  return items;
}

export default function BillingPage() {
  const { refreshSession } = useAuth();
  const [data, setData] = useState<BillingStatusResponse | null>(null);
  const [selectedPlan, setSelectedPlan] = useState<PaidPlanTier | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyPlan, setBusyPlan] = useState<PaidPlanTier | null>(null);
  const [openingPortal, setOpeningPortal] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const loadBilling = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/billing/status", { cache: "no-store" });
      const body = (await res.json()) as BillingStatusResponse & {
        error?: string;
      };
      if (!res.ok) {
        throw new Error(body.error || "Failed to load billing details");
      }
      setData(body);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to load billing details",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (typeof window !== "undefined") {
      const sp = new URLSearchParams(window.location.search);
      const p = sp.get("plan");
      if (p === "starter" || p === "pro") {
        setSelectedPlan(p);
      }
    }
    void loadBilling();
  }, [loadBilling]);

  const handleCheckout = async (planTier: PaidPlanTier) => {
    if (busyPlan) return;
    setBusyPlan(planTier);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await fetch("/api/billing/bachs/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planTier }),
      });
      const body = (await res.json()) as {
        checkoutUrl?: string;
        error?: string;
      };
      if (!res.ok || !body.checkoutUrl) {
        throw new Error(body.error || "Failed to start Bachs checkout");
      }
      window.location.href = body.checkoutUrl;
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to open Bachs checkout",
      );
      setBusyPlan(null);
    }
  };

  const handleOpenPortal = async () => {
    if (openingPortal) return;
    setOpeningPortal(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/billing/bachs/portal", { method: "POST" });
      const body = (await res.json()) as { url?: string; error?: string };
      if (!res.ok || !body.url) {
        throw new Error(body.error || "Failed to open billing portal");
      }
      window.location.href = body.url;
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to open billing portal",
      );
      setOpeningPortal(false);
    }
  };

  const handleCancelSubscription = async () => {
    if (cancelling) return;
    const confirmed = window.confirm(
      "Cancel auto-renewal? Your current plan remains active until the end of your paid billing cycle.",
    );
    if (!confirmed) return;

    setCancelling(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const cancelEndpoint =
        data?.provider === "paystack"
          ? "/api/billing/paystack/cancel"
          : "/api/billing/bachs/cancel";
      const res = await fetch(cancelEndpoint, { method: "POST" });
      const body = (await res.json()) as { error?: string };
      if (!res.ok) {
        throw new Error(body.error || "Failed to cancel auto-renewal");
      }
      setStatusMsg(
        "Auto-renewal cancelled. You keep access until the end of your current paid period.",
      );
      await Promise.all([loadBilling(), refreshSession()]);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to cancel subscription",
      );
    } finally {
      setCancelling(false);
    }
  };

  const sub = data?.subscription ?? null;
  const currentTier = sub?.planTier ?? null;
  const creditsCfg = data?.creditsConfig ?? {
    secondsPerCredit: 60,
    dailyExportFairUseCap: 30,
    daily4kExportFairUseCap: 10,
  };
  const creditMinutesLabel =
    creditsCfg.secondsPerCredit === 60
      ? "1 minute"
      : `${creditsCfg.secondsPerCredit} seconds`;

  const getPaidButtonState = (
    tier: PaidPlanTier,
  ): { label: string; disabled: boolean } => {
    if (busyPlan === tier) {
      return { label: "Opening Checkout...", disabled: true };
    }
    if (!sub) {
      return {
        label: `Subscribe to ${PLAN_CONFIG[tier].label} →`,
        disabled: busyPlan !== null,
      };
    }
    if (sub.isAdmin && tier === "pro" && !sub.hasActiveSubscription) {
      return { label: "Admin access", disabled: true };
    }
    if (sub.personalPlanTier === tier) {
      if (sub.isManualGrant) {
        return { label: "Manual access", disabled: true };
      }
      if (sub.hasActiveSubscription) {
        return { label: "Active plan", disabled: true };
      }
      if (
        sub.accessReason === "non_renewing_period" ||
        sub.accessReason === "cancelled_period"
      ) {
        return {
          label: `Resubscribe to ${PLAN_CONFIG[tier].label} →`,
          disabled: busyPlan !== null,
        };
      }
      if (sub.accessReason === "past_due_grace") {
        return { label: "Payment past due", disabled: true };
      }
    }
    return {
      label: `Subscribe to ${PLAN_CONFIG[tier].label} →`,
      disabled: busyPlan !== null,
    };
  };

  const starterBtn = getPaidButtonState("starter");
  const proBtn = getPaidButtonState("pro");
  const badge = sub ? getStatusBadge(sub) : null;

  return (
    <div className="min-h-screen bg-surface-page text-text-main">
      <StudioNav />
      <main className="mx-auto max-w-[1200px] px-4 py-8 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0">
            <span className="font-script text-[18px] text-[#f2503f]">
              ( billing &amp; plans )
            </span>
            <h1 className="text-3xl font-medium tracking-[-0.03em] text-text-main">
              Plans and billing
            </h1>
            <p className="mt-1 text-xs leading-relaxed text-text-muted">
              Pay securely via Bachs — Visa, Mastercard, bank transfer, mobile
              money, or USDC/USDT.
            </p>
          </div>
          <Link
            href="/dashboard"
            className="rounded-full border border-surface-border bg-surface-card px-4 py-2 text-xs font-medium text-text-main transition hover:border-black/30 dark:hover:border-white/30"
          >
            Back to Studio
          </Link>
        </div>

        {data && !data.bachsConfigured && (
          <div className="mt-5 rounded-2xl border border-amber-300 bg-amber-50 px-5 py-4 text-sm text-amber-950 dark:border-amber-500/40 dark:bg-amber-950/40 dark:text-amber-100">
            <strong>Bachs billing not configured yet:</strong> Add{" "}
            <code className="rounded bg-black/5 px-1.5 py-0.5 text-xs dark:bg-white/10">
              BACHS_API_KEY
            </code>
            ,{" "}
            <code className="rounded bg-black/5 px-1.5 py-0.5 text-xs dark:bg-white/10">
              BACHS_WEBHOOK_SECRET
            </code>
            ,{" "}
            <code className="rounded bg-black/5 px-1.5 py-0.5 text-xs dark:bg-white/10">
              BACHS_PRODUCT_STARTER
            </code>
            , and{" "}
            <code className="rounded bg-black/5 px-1.5 py-0.5 text-xs dark:bg-white/10">
              BACHS_PRODUCT_PRO
            </code>{" "}
            to your environment variables to enable global checkouts.
          </div>
        )}

        {errorMsg && (
          <div className="mt-5 rounded-2xl border border-red-200 bg-red-50 px-5 py-3.5 text-sm text-red-700 dark:border-red-500/40 dark:bg-red-950/40 dark:text-red-200">
            {errorMsg}
          </div>
        )}

        {statusMsg && (
          <div className="mt-5 rounded-2xl border border-emerald-200 bg-emerald-50 px-5 py-3.5 text-sm text-emerald-900 dark:border-emerald-500/40 dark:bg-emerald-950/40 dark:text-emerald-200">
            {statusMsg}
          </div>
        )}

        {/* Current Plan Summary */}
        <section className="mt-6 rounded-[28px] border border-surface-border bg-surface-card p-5 shadow-sm sm:p-8">
          {loading || !data || !sub || !badge ? (
            <p className="text-sm text-text-muted">Loading billing status...</p>
          ) : (
            <div className="flex flex-col gap-5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="font-mono-tech text-[10px] uppercase tracking-wider text-text-muted">
                  Current Plan
                </p>
                <div className="mt-1 flex flex-wrap items-center gap-2.5">
                  <span className="text-2xl font-semibold text-text-main">
                    {PLAN_CONFIG[sub.planTier].label}
                  </span>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wide ${badge.className}`}
                  >
                    {badge.label}
                  </span>
                </div>
                <p className="mt-1.5 text-xs leading-relaxed text-text-muted">
                  {data.planSummary.remainingCredits} /{" "}
                  {data.planSummary.monthlyCreditsTotal} credits remaining{" "}
                  {data.planSummary.periodKey?.startsWith("sub_")
                    ? "this billing period"
                    : "this month"}{" "}
                  • {data.planSummary.seatCap} seat
                  {data.planSummary.seatCap === 1 ? "" : "s"} • max{" "}
                  {PLAN_CONFIG[sub.planTier].maxExportResolution.toUpperCase()}{" "}
                  exports
                </p>
                <p className="mt-1 text-xs leading-relaxed text-text-main/80">
                  {getScheduleLine(sub)}
                </p>
                {data.provider === "paystack" &&
                  sub.hasSubscription &&
                  !sub.hasPortal && (
                    <p className="mt-1 text-[11px] text-text-muted">
                      Managed via Paystack: auto-renewal can be cancelled here.
                      A self-serve billing portal is only available for Bachs
                      subscriptions.
                    </p>
                  )}
              </div>

              {(sub.hasPortal || sub.canCancel) && (
                <div className="flex flex-wrap items-center gap-2">
                  {sub.hasPortal && (
                    <button
                      type="button"
                      disabled={openingPortal}
                      onClick={() => void handleOpenPortal()}
                      className="rounded-full border border-surface-border bg-surface-raised px-4 py-2 text-xs font-semibold text-text-main transition hover:border-black/30 disabled:opacity-50 dark:hover:border-white/30"
                    >
                      {openingPortal ? "Opening..." : "Manage Billing Portal"}
                    </button>
                  )}
                  {sub.canCancel && (
                    <button
                      type="button"
                      disabled={cancelling}
                      onClick={() => void handleCancelSubscription()}
                      className="rounded-full border border-red-200 bg-red-50 px-4 py-2 text-xs font-semibold text-red-700 transition hover:bg-red-100 disabled:opacity-50 dark:border-red-500/40 dark:bg-red-950/40 dark:text-red-200 dark:hover:bg-red-950/70"
                    >
                      {cancelling ? "Cancelling..." : "Cancel Auto-Renewal"}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </section>

        {/* Credits explanation & export quality note */}
        <div className="mt-4 flex flex-col gap-2 rounded-2xl border border-surface-border bg-surface-card/70 px-4 py-3 text-xs text-text-muted sm:flex-row sm:items-center sm:justify-between sm:px-5">
          <p className="flex items-start gap-2">
            <Icon
              icon="solar:bolt-linear"
              className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#f2503f]"
            />
            <span>
              <strong className="font-semibold text-text-main">
                How credits work:
              </strong>{" "}
              1 credit = {creditMinutesLabel} of source video (rounded up),
              charged once per analysis. Re-edits and exports use 0 extra
              credits (fair-use cap: {creditsCfg.dailyExportFairUseCap}/day,{" "}
              {creditsCfg.daily4kExportFairUseCap}/day in 4K) and reset monthly.
            </span>
          </p>
        </div>

        {/* Plan Cards */}
        <section className="mt-6 grid gap-5 md:grid-cols-3">
          {/* Free */}
          <article className="flex flex-col justify-between rounded-[28px] border border-surface-border bg-surface-card p-6 shadow-sm">
            <div>
              <h2 className="text-xl font-semibold text-text-main">
                {PLAN_CONFIG.free.label}
              </h2>
              <p className="mt-1 text-3xl font-medium text-text-main">
                {formatUsd(PLAN_CONFIG.free.priceUsd)}
                <span className="text-xs font-normal text-text-muted">
                  {" "}
                  /month
                </span>
              </p>
              <ul className="mt-5 space-y-2.5 text-xs">
                {buildPlanChecklist("free").map((item) => (
                  <li
                    key={item.label}
                    className={`flex items-start gap-2 ${
                      item.included
                        ? "text-text-main"
                        : "text-text-muted/65 line-through decoration-current/30"
                    }`}
                  >
                    <Icon
                      icon={
                        item.included
                          ? "solar:check-circle-bold"
                          : "solar:minus-circle-linear"
                      }
                      className={`mt-0.5 h-4 w-4 shrink-0 ${
                        item.included
                          ? "text-emerald-600 dark:text-emerald-400"
                          : "text-text-muted/50"
                      }`}
                    />
                    <span>{item.label}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="mt-6 border-t border-surface-border pt-4">
              <span className="inline-block rounded-full bg-surface-raised px-4 py-2 text-xs font-medium text-text-muted">
                {currentTier === "free" ? "Current Plan" : "Baseline Tier"}
              </span>
            </div>
          </article>

          {/* Starter */}
          <article
            className={`flex flex-col justify-between rounded-[28px] bg-surface-card p-6 shadow-sm ${
              selectedPlan === "starter"
                ? "ring-2 ring-[#f2503f]"
                : "border border-surface-border"
            }`}
          >
            <div>
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-xl font-semibold text-text-main">
                  {PLAN_CONFIG.starter.label}
                </h2>
                <span className="font-mono-tech shrink-0 rounded-full bg-[#f2503f] px-2.5 py-0.5 text-[10px] font-bold uppercase text-white">
                  Recommended
                </span>
              </div>
              <p className="mt-1 text-3xl font-medium text-text-main">
                {formatUsd(PLAN_CONFIG.starter.priceUsd)}
                <span className="text-xs font-normal text-text-muted">
                  {" "}
                  /month
                </span>
              </p>
              <ul className="mt-5 space-y-2.5 text-xs">
                {buildPlanChecklist("starter").map((item) => (
                  <li
                    key={item.label}
                    className={`flex items-start gap-2 ${
                      item.included
                        ? "text-text-main"
                        : "text-text-muted/65 line-through decoration-current/30"
                    }`}
                  >
                    <Icon
                      icon={
                        item.included
                          ? "solar:check-circle-bold"
                          : "solar:minus-circle-linear"
                      }
                      className={`mt-0.5 h-4 w-4 shrink-0 ${
                        item.included
                          ? "text-emerald-600 dark:text-emerald-400"
                          : "text-text-muted/50"
                      }`}
                    />
                    <span>{item.label}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="mt-6 border-t border-surface-border pt-4">
              <button
                type="button"
                disabled={starterBtn.disabled}
                onClick={() => void handleCheckout("starter")}
                className="btn-dark inline-flex w-full items-center justify-center gap-2 rounded-full px-5 py-2.5 text-xs font-semibold disabled:opacity-50"
              >
                <Icon icon="solar:card-linear" className="h-4 w-4" />
                <span>{starterBtn.label}</span>
              </button>
            </div>
          </article>

          {/* Pro */}
          <article
            className={`flex flex-col justify-between rounded-[28px] bg-[#0a0a0a] p-6 text-white shadow-sm dark:border dark:border-white/15 dark:bg-[#111114] ${
              selectedPlan === "pro" ? "ring-2 ring-[#f2503f]" : ""
            }`}
          >
            <div>
              <h2 className="text-xl font-semibold text-white">
                {PLAN_CONFIG.pro.label}
              </h2>
              <p className="mt-1 text-3xl font-medium text-white">
                {formatUsd(PLAN_CONFIG.pro.priceUsd)}
                <span className="text-xs font-normal text-white/60">
                  {" "}
                  /month
                </span>
              </p>
              <ul className="mt-5 space-y-2.5 text-xs">
                {buildPlanChecklist("pro").map((item) => (
                  <li
                    key={item.label}
                    className="flex items-start gap-2 text-white/90"
                  >
                    <Icon
                      icon="solar:check-circle-bold"
                      className="mt-0.5 h-4 w-4 shrink-0 text-[#f2503f]"
                    />
                    <span>{item.label}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="mt-6 border-t border-white/10 pt-4">
              <button
                type="button"
                disabled={proBtn.disabled}
                onClick={() => void handleCheckout("pro")}
                className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-white px-5 py-2.5 text-xs font-semibold text-[#111111] transition hover:bg-[#ececea] disabled:opacity-60"
              >
                <Icon icon="solar:card-linear" className="h-4 w-4" />
                <span>{proBtn.label}</span>
              </button>
            </div>
          </article>
        </section>

        <p className="mt-4 text-center text-xs text-text-muted">
          Export quality depends on your source video — renders scale to your
          selected resolution, so lower-resolution uploads will not gain extra
          detail at 1080p or 4K. Downgrading never deletes existing projects or
          exported clips.
        </p>

        {/* Billing History */}
        {data && data.history.length > 0 && (
          <section className="mt-6 rounded-[28px] border border-surface-border bg-surface-card p-6 shadow-sm">
            <h2 className="text-base font-semibold text-text-main">
              Billing History
            </h2>
            <div className="mt-3 divide-y divide-surface-border text-xs">
              {data.history.map((item) => (
                <div
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-2 py-2.5"
                >
                  <div className="min-w-0">
                    <span className="font-semibold text-text-main">
                      {item.event_type}
                    </span>
                    {item.plan_tier && (
                      <span className="ml-2 rounded-full bg-surface-raised px-2 py-0.5 text-[10px] uppercase text-text-muted">
                        {item.plan_tier}
                      </span>
                    )}
                    {item.reference && (
                      <span className="ml-2 break-all font-mono text-[11px] text-text-muted">
                        {item.reference}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-3 text-text-muted">
                    {typeof item.amount_kobo === "number" && (
                      <span className="font-semibold text-text-main">
                        {formatHistoryAmount(item.amount_kobo, item.currency)}
                      </span>
                    )}
                    <span>
                      {new Date(item.created_at).toLocaleDateString()}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}
      </main>
    </div>
  );
}

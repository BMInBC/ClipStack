"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Icon } from "@iconify/react";
import {
  formatNgn,
  getPaystackPlanCode,
  type PaidPlanTier,
  PLAN_CONFIG,
  type PlanTier,
} from "@clipstack/shared";
import { useAuth } from "@/components/AuthProvider";
import { StudioNav } from "@/components/StudioNav";

interface BillingStatusResponse {
  paystackConfigured: boolean;
  subscription: {
    planTier: PlanTier;
    personalPlanTier: PlanTier;
    status: string;
    currentPeriodEnd: string | null;
    hasSubscription: boolean;
    canCancel: boolean;
  };
  planSummary: {
    planTier: PlanTier;
    monthlyCreditsTotal: number;
    usedCreditsThisMonth: number;
    remainingCredits: number;
    seatCap: number;
  };
  history: Array<{
    id: string;
    event_type: string;
    plan_tier: string | null;
    amount_kobo: number | null;
    currency: string | null;
    reference: string | null;
    created_at: string;
  }>;
}

export default function BillingPage() {
  const { refreshSession } = useAuth();
  const [data, setData] = useState<BillingStatusResponse | null>(null);
  const [selectedPlan, setSelectedPlan] = useState<PaidPlanTier | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyPlan, setBusyPlan] = useState<PaidPlanTier | null>(null);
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
      const res = await fetch("/api/billing/paystack/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planTier }),
      });
      const body = (await res.json()) as {
        authorizationUrl?: string;
        error?: string;
      };
      if (!res.ok || !body.authorizationUrl) {
        throw new Error(body.error || "Failed to start Paystack checkout");
      }
      window.location.href = body.authorizationUrl;
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to open Paystack checkout",
      );
      setBusyPlan(null);
    }
  };

  const handleCancelSubscription = async () => {
    if (cancelling) return;
    const confirmed = window.confirm(
      "Cancel Paystack auto-renewal? Your current plan remains active until the end of the billing cycle.",
    );
    if (!confirmed) return;

    setCancelling(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await fetch("/api/billing/paystack/cancel", {
        method: "POST",
      });
      const body = (await res.json()) as { error?: string };
      if (!res.ok) {
        throw new Error(body.error || "Failed to cancel auto-renewal");
      }
      setStatusMsg("Auto-renewal cancelled. No future charges will be made.");
      await Promise.all([loadBilling(), refreshSession()]);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to cancel subscription",
      );
    } finally {
      setCancelling(false);
    }
  };

  const currentTier = data?.subscription.planTier ?? "free";

  return (
    <div className="min-h-screen bg-[#ececea] text-[#111111]">
      <StudioNav />
      <main className="mx-auto max-w-[1200px] px-4 py-8 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <span className="font-script text-[18px] text-[#f2503f]">
              ( billing &amp; plans )
            </span>
            <h1 className="text-3xl font-medium tracking-[-0.03em]">
              Subscription &amp; Paystack Billing
            </h1>
          </div>
          <Link
            href="/dashboard"
            className="rounded-full border border-black/15 bg-white px-4 py-2 text-xs font-medium text-[#111111] hover:border-black/30"
          >
            Back to Studio
          </Link>
        </div>

        {data && !data.paystackConfigured && (
          <div className="mt-5 rounded-2xl border border-amber-300 bg-amber-50 px-5 py-4 text-sm text-amber-950">
            <strong>Paystack API key not configured:</strong> Add{" "}
            <code className="rounded bg-black/5 px-1.5 py-0.5 text-xs">
              PAYSTACK_SECRET_KEY
            </code>{" "}
            to <code className="rounded bg-black/5 px-1.5 py-0.5 text-xs">apps/web/.env.local</code>{" "}
            (or <code className="rounded bg-black/5 px-1.5 py-0.5 text-xs">.env</code>)
            to enable live or test checkouts.
          </div>
        )}

        {errorMsg && (
          <div className="mt-5 rounded-2xl border border-red-200 bg-red-50 px-5 py-3.5 text-sm text-red-700">
            {errorMsg}
          </div>
        )}

        {statusMsg && (
          <div className="mt-5 rounded-2xl border border-emerald-200 bg-emerald-50 px-5 py-3.5 text-sm text-emerald-900">
            {statusMsg}
          </div>
        )}

        {/* Current Plan Summary */}
        <section className="mt-6 rounded-[28px] bg-white p-6 shadow-sm sm:p-8">
          {loading || !data ? (
            <p className="text-sm text-[#6f6f6d]">Loading billing status...</p>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-6">
              <div>
                <p className="font-mono-tech text-[10px] uppercase tracking-wider text-[#6f6f6d]">
                  Current Plan
                </p>
                <div className="mt-1 flex items-center gap-3">
                  <span className="text-2xl font-semibold">
                    {PLAN_CONFIG[currentTier].label}
                  </span>
                  <span className="rounded-full bg-[#111111] px-2.5 py-0.5 text-[10px] font-bold uppercase text-white">
                    {data.subscription.status}
                  </span>
                </div>
                <p className="mt-1.5 text-xs text-[#6f6f6d]">
                  {data.planSummary.remainingCredits} /{" "}
                  {data.planSummary.monthlyCreditsTotal} credits remaining this
                  month • {data.planSummary.seatCap} seat(s) • max{" "}
                  {PLAN_CONFIG[currentTier].maxExportResolution.toUpperCase()}{" "}
                  exports
                  {data.subscription.currentPeriodEnd &&
                    ` • Next billing date: ${new Date(
                      data.subscription.currentPeriodEnd,
                    ).toLocaleDateString()}`}
                </p>
              </div>

              {data.subscription.canCancel && (
                <button
                  type="button"
                  disabled={cancelling}
                  onClick={() => void handleCancelSubscription()}
                  className="rounded-full border border-red-200 bg-red-50 px-4 py-2 text-xs font-semibold text-red-700 hover:bg-red-100 disabled:opacity-50"
                >
                  {cancelling ? "Cancelling..." : "Cancel Auto-Renewal"}
                </button>
              )}
            </div>
          )}
        </section>

        {/* Plan Cards */}
        <section className="mt-6 grid gap-5 md:grid-cols-3">
          {/* Free */}
          <article className="flex flex-col justify-between rounded-[28px] bg-white p-6 shadow-sm">
            <div>
              <h2 className="text-xl font-semibold">{PLAN_CONFIG.free.label}</h2>
              <p className="mt-1 text-3xl font-medium">
                {formatNgn(PLAN_CONFIG.free.priceNgn)}
                <span className="text-xs font-normal text-[#6f6f6d]">
                  {" "}
                  /month
                </span>
              </p>
              <p className="mt-2 text-xs text-[#6f6f6d]">
                {PLAN_CONFIG.free.monthlyCredits} credits/mo •{" "}
                {PLAN_CONFIG.free.baseSeats} seat • 720p no watermark
              </p>
            </div>
            <div className="mt-6 border-t border-black/10 pt-4">
              <span className="inline-block rounded-full bg-[#ececea] px-4 py-2 text-xs font-medium text-[#6f6f6d]">
                {currentTier === "free" ? "Current Plan" : "Baseline Tier"}
              </span>
            </div>
          </article>

          {/* Starter */}
          <article
            className={`flex flex-col justify-between rounded-[28px] bg-white p-6 shadow-sm ${
              selectedPlan === "starter"
                ? "ring-2 ring-[#f2503f]"
                : "border border-black/10"
            }`}
          >
            <div>
              <div className="flex items-center justify-between">
                <h2 className="text-xl font-semibold">
                  {PLAN_CONFIG.starter.label}
                </h2>
                <span className="font-mono-tech rounded-full bg-[#f2503f] px-2.5 py-0.5 text-[10px] font-bold uppercase text-white">
                  Most Popular
                </span>
              </div>
              <p className="mt-1 text-3xl font-medium">
                {formatNgn(PLAN_CONFIG.starter.priceNgn)}
                <span className="text-xs font-normal text-[#6f6f6d]">
                  {" "}
                  /month (${PLAN_CONFIG.starter.priceUsd})
                </span>
              </p>
              <p className="mt-2 text-xs leading-relaxed text-[#6f6f6d]">
                {PLAN_CONFIG.starter.monthlyCredits} shared credits/mo •{" "}
                {PLAN_CONFIG.starter.baseSeats} seats • 1080p • 1:1 &amp; 16:9 •
                Brand Kits • Packaging • Virality estimates • Paste Link
              </p>
              <p className="mt-2 font-mono text-[10px] text-[#9a9a98]">
                Plan ID: {getPaystackPlanCode("starter")}
              </p>
            </div>
            <div className="mt-6 border-t border-black/10 pt-4">
              <button
                type="button"
                disabled={busyPlan !== null || data?.subscription.personalPlanTier === "starter"}
                onClick={() => void handleCheckout("starter")}
                className="btn-dark inline-flex w-full items-center justify-center gap-2 rounded-full px-5 py-2.5 text-xs font-semibold disabled:opacity-50"
              >
                <Icon icon="solar:card-linear" className="h-4 w-4" />
                <span>
                  {busyPlan === "starter"
                    ? "Redirecting to Paystack..."
                    : data?.subscription.personalPlanTier === "starter"
                      ? "Active on Starter"
                      : "Subscribe with Paystack →"}
                </span>
              </button>
            </div>
          </article>

          {/* Pro */}
          <article
            className={`flex flex-col justify-between rounded-[28px] bg-[#0a0a0a] p-6 text-white shadow-sm ${
              selectedPlan === "pro" ? "ring-2 ring-[#f2503f]" : ""
            }`}
          >
            <div>
              <h2 className="text-xl font-semibold">{PLAN_CONFIG.pro.label}</h2>
              <p className="mt-1 text-3xl font-medium">
                {formatNgn(PLAN_CONFIG.pro.priceNgn)}
                <span className="text-xs font-normal text-white/60">
                  {" "}
                  /month (${PLAN_CONFIG.pro.priceUsd})
                </span>
              </p>
              <p className="mt-2 text-xs leading-relaxed text-white/70">
                {PLAN_CONFIG.pro.monthlyCredits} shared credits/mo •{" "}
                {PLAN_CONFIG.pro.baseSeats} seats • 4K master exports •
                Per-frame Moving-Subject Tracking • All Starter features
              </p>
              <p className="mt-2 font-mono text-[10px] text-white/40">
                Plan ID: {getPaystackPlanCode("pro")}
              </p>
            </div>
            <div className="mt-6 border-t border-white/10 pt-4">
              <button
                type="button"
                disabled={busyPlan !== null || data?.subscription.personalPlanTier === "pro"}
                onClick={() => void handleCheckout("pro")}
                className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-white px-5 py-2.5 text-xs font-semibold text-[#111111] hover:bg-[#ececea] disabled:opacity-50"
              >
                <Icon icon="solar:card-linear" className="h-4 w-4" />
                <span>
                  {busyPlan === "pro"
                    ? "Redirecting to Paystack..."
                    : data?.subscription.personalPlanTier === "pro"
                      ? "Active on Pro"
                      : "Subscribe with Paystack →"}
                </span>
              </button>
            </div>
          </article>
        </section>

        {/* Billing History */}
        {data && data.history.length > 0 && (
          <section className="mt-6 rounded-[28px] bg-white p-6 shadow-sm">
            <h2 className="text-base font-semibold">Billing History</h2>
            <div className="mt-3 divide-y divide-black/10 text-xs">
              {data.history.map((item) => (
                <div
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-2 py-2.5"
                >
                  <div>
                    <span className="font-semibold text-[#111111]">
                      {item.event_type}
                    </span>
                    {item.plan_tier && (
                      <span className="ml-2 rounded-full bg-[#ececea] px-2 py-0.5 text-[10px] uppercase">
                        {item.plan_tier}
                      </span>
                    )}
                    {item.reference && (
                      <span className="ml-2 font-mono text-[11px] text-[#6f6f6d]">
                        {item.reference}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-3 text-[#6f6f6d]">
                    {typeof item.amount_kobo === "number" && (
                      <span className="font-semibold text-[#111111]">
                        {formatNgn(item.amount_kobo / 100)}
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

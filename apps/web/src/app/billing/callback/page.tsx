"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Icon } from "@iconify/react";
import { PLAN_CONFIG, type PlanTier } from "@clipstack/shared";
import { useAuth } from "@/components/AuthProvider";
import { StudioNav } from "@/components/StudioNav";

export default function BillingCallbackPage() {
  const { refreshSession } = useAuth();
  const [status, setStatus] = useState<"verifying" | "success" | "error">(
    "verifying",
  );
  const [planTier, setPlanTier] = useState<PlanTier | null>(null);
  const [reference, setReference] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const sp = new URLSearchParams(window.location.search);
    const checkoutId = sp.get("checkout_id")?.trim() || "";
    const legacyRef = (sp.get("reference") || sp.get("trxref") || "").trim();

    setReference(checkoutId || legacyRef || null);

    if (!checkoutId && !legacyRef) {
      setStatus("error");
      setErrorMsg("Missing payment reference in callback URL.");
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const verifyUrl = checkoutId
          ? `/api/billing/bachs/verify?checkout_id=${encodeURIComponent(checkoutId)}`
          : `/api/billing/paystack/verify?reference=${encodeURIComponent(legacyRef)}`;
        const res = await fetch(verifyUrl, { cache: "no-store" });
        const body = (await res.json()) as {
          ok?: boolean;
          planTier?: PlanTier;
          error?: string;
        };
        if (!res.ok || !body.ok || !body.planTier) {
          throw new Error(body.error || "Payment verification failed");
        }
        await refreshSession();
        if (!cancelled) {
          setPlanTier(body.planTier);
          setStatus("success");
        }
      } catch (err) {
        if (!cancelled) {
          setErrorMsg(
            err instanceof Error ? err.message : "Payment verification failed",
          );
          setStatus("error");
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [refreshSession]);

  return (
    <div className="min-h-screen bg-[#ececea] text-[#111111]">
      <StudioNav />
      <main className="mx-auto max-w-[640px] px-5 py-16">
        <div className="rounded-[28px] bg-white p-8 text-center shadow-sm sm:p-10">
          {status === "verifying" && (
            <>
              <div className="mx-auto h-10 w-10 animate-spin rounded-full border-2 border-black/15 border-t-[#f2503f]" />
              <h1 className="mt-4 text-2xl font-medium">
                Verifying your payment...
              </h1>
              <p className="mt-2 text-sm text-[#6f6f6d]">
                Confirming your subscription and unlocking your ClipStack plan.
              </p>
            </>
          )}

          {status === "success" && (
            <>
              <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-emerald-100 text-emerald-700">
                <Icon icon="solar:check-circle-linear" className="h-7 w-7" />
              </span>
              <h1 className="mt-4 text-2xl font-medium">
                Welcome to ClipStack{" "}
                {planTier ? PLAN_CONFIG[planTier].label : ""}!
              </h1>
              <p className="mt-2 text-sm text-[#6f6f6d]">
                Your subscription is active
                {reference ? ` (Ref: ${reference})` : ""}. Your monthly credits
                and plan features are ready immediately.
              </p>
              <div className="mt-6 flex flex-wrap justify-center gap-3">
                <Link
                  href="/dashboard"
                  className="btn-dark rounded-full px-6 py-2.5 text-sm font-medium"
                >
                  Open Studio →
                </Link>
                <Link
                  href="/billing"
                  className="rounded-full border border-black/15 px-5 py-2.5 text-sm font-medium text-[#111111]"
                >
                  Manage Billing
                </Link>
              </div>
            </>
          )}

          {status === "error" && (
            <>
              <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-red-100 text-red-700">
                <Icon icon="solar:danger-triangle-linear" className="h-7 w-7" />
              </span>
              <h1 className="mt-4 text-2xl font-medium">
                Could not verify payment
              </h1>
              <p className="mt-2 text-sm text-red-700">
                {errorMsg || "Please try again or contact support."}
              </p>
              <div className="mt-6 flex justify-center gap-3">
                <Link
                  href="/billing"
                  className="btn-dark rounded-full px-6 py-2.5 text-sm font-medium"
                >
                  Back to Billing
                </Link>
              </div>
            </>
          )}
        </div>
      </main>
    </div>
  );
}

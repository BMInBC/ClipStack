import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "@/lib/auth";
import { isBachsConfigured } from "@/lib/bachs";
import { pool } from "@/lib/db";
import { getUserPlanAndCreditSummary } from "@/lib/workspace";

export async function GET(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;
    const user = auth.user;

    const [summary, userRowRes, eventsRes] = await Promise.all([
      getUserPlanAndCreditSummary(user.id),
      pool.query<{
        bachs_customer_id: string | null;
        bachs_subscription_id: string | null;
        paystack_customer_code: string | null;
        paystack_subscription_code: string | null;
        paystack_email_token: string | null;
        subscription_status: string;
        current_period_end: string | null;
      }>(
        `SELECT bachs_customer_id,
                bachs_subscription_id,
                paystack_customer_code,
                paystack_subscription_code,
                paystack_email_token,
                subscription_status,
                current_period_end
         FROM users
         WHERE id = $1
         LIMIT 1`,
        [user.id],
      ),
      pool.query<{
        id: string;
        provider: string | null;
        event_type: string;
        plan_tier: string | null;
        amount_kobo: number | null;
        currency: string | null;
        reference: string | null;
        created_at: string;
      }>(
        `SELECT id, provider, event_type, plan_tier, amount_kobo, currency, reference, created_at
         FROM billing_events
         WHERE user_id = $1
         ORDER BY created_at DESC
         LIMIT 20`,
        [user.id],
      ),
    ]);

    const uRow = userRowRes.rows[0];
    const hasBachsSub = Boolean(uRow?.bachs_subscription_id);
    const hasPaystackSub = Boolean(uRow?.paystack_subscription_code);
    const hasSubscription = hasBachsSub || hasPaystackSub;
    const provider: "bachs" | "paystack" = hasBachsSub
      ? "bachs"
      : hasPaystackSub
        ? "paystack"
        : "bachs";

    const canCancel = Boolean(
      uRow?.subscription_status === "active" &&
        (hasBachsSub ||
          (uRow?.paystack_subscription_code && uRow?.paystack_email_token)),
    );
    const hasPortal = Boolean(uRow?.bachs_customer_id);

    return NextResponse.json({
      bachsConfigured: isBachsConfigured(),
      provider,
      subscription: {
        planTier: summary.planTier,
        personalPlanTier: summary.personalPlanTier,
        status: uRow?.subscription_status ?? "inactive",
        currentPeriodEnd: uRow?.current_period_end ?? null,
        hasSubscription,
        hasPortal,
        canCancel,
      },
      planSummary: summary,
      history: eventsRes.rows,
    });
  } catch (err) {
    console.error("[GET /api/billing/status]", err);
    return NextResponse.json(
      { error: "Failed to load billing status" },
      { status: 500 },
    );
  }
}

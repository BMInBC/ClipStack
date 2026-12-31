import { NextResponse } from "next/server";
import {
  getCreditsConfig,
  resolveUserSubscriptionEntitlement,
} from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { isBachsConfigured } from "@/lib/bachs";
import { COLLECTIONS, db } from "@/lib/db";
import { getUserWorkspaceSummaries } from "@/lib/workspace";

export async function GET(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;
    const user = auth.user;

    // Resolve personal + team summaries (personal is always the user's own
    // subscription, credits, and seat cap — never masked by a team they joined).
    const workspaces = await getUserWorkspaceSummaries(user.id);
    const summary = workspaces.personal;

    const [userSnap, eventsSnap] = await Promise.all([
      db.collection(COLLECTIONS.users).doc(user.id).get(),
      db
        .collection(COLLECTIONS.billingEvents)
        .where("user_id", "==", user.id)
        .orderBy("created_at", "desc")
        .limit(20)
        .get(),
    ]);

    const uRow = (userSnap.data() ?? {}) as Record<string, unknown>;
    const entitlement = resolveUserSubscriptionEntitlement(uRow);
    const hasBachsSub = Boolean(uRow.bachs_subscription_id);
    const hasPaystackSub = Boolean(uRow.paystack_subscription_code);
    const hasSubscription = hasBachsSub || hasPaystackSub;
    const provider: "bachs" | "paystack" = hasBachsSub
      ? "bachs"
      : hasPaystackSub
        ? "paystack"
        : "bachs";

    const canCancel = Boolean(
      entitlement.status === "active" &&
        (hasBachsSub ||
          (uRow.paystack_subscription_code && uRow.paystack_email_token)),
    );
    const hasPortal = Boolean(uRow.bachs_customer_id);
    const creditsConfig = getCreditsConfig();

    const history = eventsSnap.docs.map((doc) => {
      const d = doc.data() as Record<string, unknown>;
      return {
        id: doc.id,
        provider: (d.provider as string | null | undefined) ?? null,
        event_type: String(d.event_type ?? ""),
        plan_tier: (d.plan_tier as string | null | undefined) ?? null,
        amount_kobo:
          d.amount_kobo !== null && d.amount_kobo !== undefined
            ? Number(d.amount_kobo)
            : null,
        currency: (d.currency as string | null | undefined) ?? null,
        reference: (d.reference as string | null | undefined) ?? null,
        created_at: String(d.created_at ?? ""),
      };
    });

    return NextResponse.json({
      bachsConfigured: isBachsConfigured(),
      provider,
      creditsConfig: {
        secondsPerCredit: creditsConfig.secondsPerCredit,
        dailyExportFairUseCap: creditsConfig.dailyExportFairUseCap,
        daily4kExportFairUseCap: creditsConfig.daily4kExportFairUseCap,
      },
      subscription: {
        planTier: summary.planTier,
        personalPlanTier: summary.personalPlanTier,
        status: entitlement.status,
        isAdmin: entitlement.isAdmin,
        isManualGrant: entitlement.isManualGrant,
        hasActiveSubscription: entitlement.hasActiveSubscription,
        accessReason: entitlement.accessReason,
        accessEndsAt: entitlement.accessEndsAt,
        gracePeriodEndsAt: entitlement.gracePeriodEndsAt,
        currentPeriodEnd:
          typeof uRow.current_period_end === "string"
            ? uRow.current_period_end
            : null,
        pastDueSince:
          typeof uRow.past_due_since === "string" ? uRow.past_due_since : null,
        hasSubscription,
        hasPortal,
        canCancel,
      },
      planSummary: summary,
      teamPlanSummary: workspaces.team,
      history,
    });
  } catch (err) {
    console.error("[GET /api/billing/status]", err);
    return NextResponse.json(
      { error: "Failed to load billing status" },
      { status: 500 },
    );
  }
}

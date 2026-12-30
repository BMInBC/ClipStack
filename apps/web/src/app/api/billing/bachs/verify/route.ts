import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "@/lib/auth";
import {
  getBachsCheckoutSession,
  getBachsSubscription,
  recordAndApplyBachsUpgrade,
  resolvePaidPlanTierFromBachsPayload,
} from "@/lib/bachs";

export async function GET(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;
    const user = auth.user;

    const url = new URL(request.url);
    const checkoutId = url.searchParams.get("checkout_id")?.trim() || "";
    if (!checkoutId) {
      return NextResponse.json(
        { error: "Missing checkout_id parameter." },
        { status: 400 },
      );
    }

    const session = await getBachsCheckoutSession(checkoutId);
    const status = String(session.status || "").toLowerCase();
    if (status !== "completed" && status !== "succeeded" && status !== "paid") {
      return NextResponse.json(
        {
          error: `Checkout is not completed yet (status: ${session.status || "pending"}).`,
        },
        { status: 400 },
      );
    }

    const metaUserId =
      typeof session.metadata?.userId === "string"
        ? session.metadata.userId
        : null;
    if (metaUserId && metaUserId !== user.id) {
      return NextResponse.json(
        { error: "This checkout belongs to a different ClipStack account." },
        { status: 403 },
      );
    }

    const productId = session.product_cart?.[0]?.product_id ?? null;
    const amountMinor =
      typeof session.amount_total === "number"
        ? session.amount_total
        : typeof session.amount === "number"
          ? session.amount
          : null;

    const planTier = resolvePaidPlanTierFromBachsPayload({
      productId,
      metadataPlanTier: session.metadata?.planTier,
      amountCents: amountMinor,
    });

    if (!planTier) {
      return NextResponse.json(
        { error: "Could not determine ClipStack plan tier from checkout." },
        { status: 400 },
      );
    }

    const subscriptionId = session.subscription_id ?? null;
    let currentPeriodEnd = session.current_period_end ?? null;
    if (!currentPeriodEnd && subscriptionId) {
      const sub = await getBachsSubscription(subscriptionId);
      currentPeriodEnd = sub?.current_period_end ?? sub?.next_billing_date ?? null;
    }

    const appliedTier = await recordAndApplyBachsUpgrade({
      eventKey: `bachs:verify:${checkoutId}`,
      eventType: "checkout.verified",
      userId: user.id,
      planTier,
      amountMinor,
      currency: session.currency ?? "USD",
      reference: checkoutId,
      customerId: session.customer_id ?? session.customer?.id ?? null,
      subscriptionId,
      currentPeriodEnd,
      status: "active",
      rawPayload: session,
    });

    return NextResponse.json({
      ok: true,
      planTier: appliedTier,
      checkoutId,
    });
  } catch (err) {
    console.error("[GET /api/billing/bachs/verify]", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Failed to verify Bachs checkout",
      },
      { status: 500 },
    );
  }
}

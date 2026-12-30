import { NextResponse } from "next/server";
import { PLAN_CONFIG, toPaystackSubunit } from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import {
  getPaystackSubscription,
  isPaystackConfigured,
  recordAndApplyPaystackUpgrade,
  resolvePaidPlanTierFromPayload,
  verifyPaystackTransaction,
} from "@/lib/paystack";

export async function GET(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;
    const user = auth.user;

    if (!isPaystackConfigured()) {
      return NextResponse.json(
        { error: "Paystack is not configured on the server." },
        { status: 503 },
      );
    }

    const { searchParams } = new URL(request.url);
    const reference =
      searchParams.get("reference")?.trim() ||
      searchParams.get("trxref")?.trim() ||
      "";
    if (!reference) {
      return NextResponse.json(
        { error: "Missing Paystack transaction reference." },
        { status: 400 },
      );
    }

    const tx = await verifyPaystackTransaction(reference);
    if (tx.status !== "success") {
      return NextResponse.json(
        {
          error: `Transaction is not successful yet (status: ${tx.status}).`,
          status: tx.status,
        },
        { status: 402 },
      );
    }

    const metaUserId =
      typeof tx.metadata?.userId === "string" ? tx.metadata.userId : null;
    const customerEmail = tx.customer?.email?.trim().toLowerCase() ?? null;
    if (
      (metaUserId && metaUserId !== user.id) ||
      (!metaUserId && customerEmail && customerEmail !== user.email.toLowerCase())
    ) {
      return NextResponse.json(
        { error: "Transaction does not belong to the signed-in account." },
        { status: 403 },
      );
    }

    const resolvedTier = resolvePaidPlanTierFromPayload({
      planCode: tx.plan_object?.plan_code ?? tx.plan,
      metadataPlanTier: tx.metadata?.planTier,
      amountKobo: tx.amount,
    });

    if (!resolvedTier) {
      return NextResponse.json(
        { error: "Could not map transaction to a ClipStack plan tier." },
        { status: 400 },
      );
    }

    const minAmount = toPaystackSubunit(PLAN_CONFIG[resolvedTier].priceNgn);
    if (tx.amount < minAmount) {
      return NextResponse.json(
        { error: "Paid amount does not match the selected plan price." },
        { status: 400 },
      );
    }

    const subscriptionCode = tx.subscription?.subscription_code ?? null;
    let nextPaymentDate = tx.subscription?.next_payment_date ?? null;
    if (!nextPaymentDate && subscriptionCode) {
      const sub = await getPaystackSubscription(subscriptionCode);
      nextPaymentDate = sub?.next_payment_date ?? null;
    }

    const appliedTier = await recordAndApplyPaystackUpgrade({
      eventKey: `verify:${tx.reference}`,
      eventType: "charge.success",
      userId: user.id,
      planTier: resolvedTier,
      amountKobo: tx.amount,
      currency: tx.currency ?? "NGN",
      reference: tx.reference,
      customerCode: tx.customer?.customer_code ?? null,
      subscriptionCode,
      emailToken: tx.subscription?.email_token ?? null,
      nextPaymentDate,
      status: "active",
      eventCreatedAt: tx.paid_at ?? null,
      rawPayload: tx,
    });

    return NextResponse.json({
      ok: true,
      planTier: appliedTier,
      reference: tx.reference,
      amountKobo: tx.amount,
      currency: tx.currency ?? "NGN",
    });
  } catch (err) {
    console.error("[GET /api/billing/paystack/verify]", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Failed to verify Paystack transaction",
      },
      { status: 500 },
    );
  }
}

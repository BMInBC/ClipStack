import { NextResponse } from "next/server";
import { normalizeDocId, nowIso } from "@clipstack/shared/firestore";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import {
  disablePaystackSubscription,
  getPaystackSubscription,
  isPaystackConfigured,
} from "@/lib/paystack";

export async function POST(request: Request) {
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

    const userRef = db.collection(COLLECTIONS.users).doc(user.id);
    const snap = await userRef.get();
    const d = (snap.data() ?? {}) as Record<string, unknown>;
    const subCode = d.paystack_subscription_code as string | undefined;
    const emailToken = d.paystack_email_token as string | undefined;

    if (!subCode || !emailToken) {
      return NextResponse.json(
        { error: "No active Paystack subscription found on your account." },
        { status: 400 },
      );
    }

    await disablePaystackSubscription(subCode, emailToken);
    const updatePatch: Record<string, unknown> = {
      subscription_status: "non_renewing",
    };
    const existingEnd = d.current_period_end;
    if (typeof existingEnd !== "string" || !existingEnd.trim()) {
      const sub = await getPaystackSubscription(subCode);
      const realEnd = sub?.next_payment_date ?? null;
      if (realEnd && Number.isFinite(Date.parse(realEnd))) {
        updatePatch.current_period_end = new Date(Date.parse(realEnd)).toISOString();
      }
    }
    await userRef.update(updatePatch);

    const eventKey = `cancel:${subCode}:${Date.now()}`;
    const docId = normalizeDocId(eventKey);
    await db
      .collection(COLLECTIONS.billingEvents)
      .doc(docId)
      .set({
        id: docId,
        provider: "paystack",
        event_key: eventKey,
        event_type: "subscription.not_renew",
        user_id: user.id,
        plan_tier: null,
        amount_kobo: null,
        currency: "NGN",
        reference: null,
        subscription_code: subCode,
        raw_payload: { requestedByUser: true },
        created_at: nowIso(),
      });

    return NextResponse.json({
      ok: true,
      subscriptionStatus: "non_renewing",
    });
  } catch (err) {
    console.error("[POST /api/billing/paystack/cancel]", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Failed to cancel auto-renewal",
      },
      { status: 500 },
    );
  }
}

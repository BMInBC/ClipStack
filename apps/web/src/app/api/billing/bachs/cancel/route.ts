import { NextResponse } from "next/server";
import { normalizeDocId, nowIso } from "@clipstack/shared/firestore";
import { requireAuthenticatedUser } from "@/lib/auth";
import { cancelBachsSubscription } from "@/lib/bachs";
import { COLLECTIONS, db } from "@/lib/db";

export async function POST(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;
    const user = auth.user;

    const userRef = db.collection(COLLECTIONS.users).doc(user.id);
    const snap = await userRef.get();
    const subId = snap.data()?.bachs_subscription_id as string | undefined;
    if (!subId) {
      return NextResponse.json(
        { error: "No active Bachs subscription found for this account." },
        { status: 400 },
      );
    }

    await cancelBachsSubscription(subId, true);
    await userRef.update({ subscription_status: "non_renewing" });

    const eventKey = `bachs:cancel:${subId}:${Date.now()}`;
    const docId = normalizeDocId(eventKey);
    await db
      .collection(COLLECTIONS.billingEvents)
      .doc(docId)
      .set({
        id: docId,
        provider: "bachs",
        event_key: eventKey,
        event_type: "subscription.cancel_requested",
        user_id: user.id,
        plan_tier: user.plan_tier,
        amount_kobo: null,
        currency: "USD",
        reference: null,
        subscription_code: subId,
        raw_payload: {},
        created_at: nowIso(),
      });

    return NextResponse.json({
      ok: true,
      status: "non_renewing",
    });
  } catch (err) {
    console.error("[POST /api/billing/bachs/cancel]", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Failed to cancel Bachs subscription",
      },
      { status: 500 },
    );
  }
}

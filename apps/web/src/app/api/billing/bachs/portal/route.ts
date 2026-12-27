import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "@/lib/auth";
import { createBachsPortalSession } from "@/lib/bachs";
import { COLLECTIONS, db } from "@/lib/db";

export async function POST(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;
    const user = auth.user;

    const snap = await db.collection(COLLECTIONS.users).doc(user.id).get();
    const customerId = snap.data()?.bachs_customer_id as string | undefined;
    if (!customerId) {
      return NextResponse.json(
        { error: "No Bachs billing account found yet. Subscribe to a plan first." },
        { status: 400 },
      );
    }

    const portal = await createBachsPortalSession(customerId);
    return NextResponse.json({ url: portal.url });
  } catch (err) {
    console.error("[POST /api/billing/bachs/portal]", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Failed to open Bachs billing portal",
      },
      { status: 500 },
    );
  }
}

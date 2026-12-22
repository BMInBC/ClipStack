import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "@/lib/auth";
import { createBachsPortalSession } from "@/lib/bachs";
import { pool } from "@/lib/db";
import { ensureAppSchema } from "@/lib/schema";

export async function POST(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;
    const user = auth.user;

    await ensureAppSchema();
    const res = await pool.query<{ bachs_customer_id: string | null }>(
      `SELECT bachs_customer_id FROM users WHERE id = $1 LIMIT 1`,
      [user.id],
    );

    const customerId = res.rows[0]?.bachs_customer_id;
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

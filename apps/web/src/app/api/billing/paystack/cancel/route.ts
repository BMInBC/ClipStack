import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import {
  disablePaystackSubscription,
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

    const res = await pool.query<{
      paystack_subscription_code: string | null;
      paystack_email_token: string | null;
    }>(
      `SELECT paystack_subscription_code, paystack_email_token
       FROM users
       WHERE id = $1
       LIMIT 1`,
      [user.id],
    );

    const row = res.rows[0];
    if (!row?.paystack_subscription_code || !row?.paystack_email_token) {
      return NextResponse.json(
        { error: "No active Paystack subscription found on your account." },
        { status: 400 },
      );
    }

    await disablePaystackSubscription(
      row.paystack_subscription_code,
      row.paystack_email_token,
    );

    await pool.query(
      "UPDATE users SET subscription_status = 'non_renewing' WHERE id = $1",
      [user.id],
    );

    await pool.query(
      `INSERT INTO billing_events (
         provider, event_key, event_type, user_id, subscription_code, raw_payload
       ) VALUES ('paystack', $1, 'subscription.not_renew', $2, $3, $4::jsonb)
       ON CONFLICT (event_key) DO NOTHING`,
      [
        `cancel:${row.paystack_subscription_code}:${Date.now()}`,
        user.id,
        row.paystack_subscription_code,
        JSON.stringify({ requestedByUser: true }),
      ],
    );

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

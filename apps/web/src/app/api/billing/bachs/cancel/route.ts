import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "@/lib/auth";
import { cancelBachsSubscription } from "@/lib/bachs";
import { pool } from "@/lib/db";
import { ensureAppSchema } from "@/lib/schema";

export async function POST(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;
    const user = auth.user;

    await ensureAppSchema();
    const res = await pool.query<{
      bachs_subscription_id: string | null;
      subscription_status: string;
    }>(
      `SELECT bachs_subscription_id, subscription_status
       FROM users
       WHERE id = $1
       LIMIT 1`,
      [user.id],
    );

    const row = res.rows[0];
    if (!row?.bachs_subscription_id) {
      return NextResponse.json(
        { error: "No active Bachs subscription found for this account." },
        { status: 400 },
      );
    }

    await cancelBachsSubscription(row.bachs_subscription_id, true);

    await pool.query(
      `UPDATE users
       SET subscription_status = 'non_renewing'
       WHERE id = $1`,
      [user.id],
    );

    await pool.query(
      `INSERT INTO billing_events (
         provider, event_key, event_type, user_id, plan_tier, subscription_code, raw_payload
       ) VALUES ('bachs', $1, 'subscription.cancel_requested', $2, $3, $4, '{}'::jsonb)
       ON CONFLICT (event_key) DO NOTHING`,
      [
        `bachs:cancel:${row.bachs_subscription_id}:${Date.now()}`,
        user.id,
        user.plan_tier,
        row.bachs_subscription_id,
      ],
    );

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

import { NextResponse } from "next/server";
import { adminUserSuspendSchema, isAdminEmail } from "@clipstack/shared";
import { requireAdminUser } from "@/lib/auth";
import { pool } from "@/lib/db";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAdminUser(request);
    if (auth.response) return auth.response;

    const { id: targetUserId } = await context.params;
    const body = (await request.json()) as unknown;
    const parsed = adminUserSuspendSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid suspension payload" },
        { status: 400 },
      );
    }

    const userRes = await pool.query<{ id: string; email: string }>(
      "SELECT id, email FROM users WHERE id = $1 LIMIT 1",
      [targetUserId],
    );
    const targetUser = userRes.rows[0];
    if (!targetUser) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    if (isAdminEmail(targetUser.email)) {
      return NextResponse.json(
        { error: "Cannot suspend an administrator account." },
        { status: 400 },
      );
    }

    if (parsed.data.action === "suspend") {
      const updated = await pool.query(
        `UPDATE users
         SET suspended_at = COALESCE(suspended_at, NOW()),
             suspension_reason = $1
         WHERE id = $2
         RETURNING id, email, valid_infringement_count, repeat_infringer_flagged_at, suspended_at, suspension_reason`,
        [
          parsed.data.reason ||
            "Suspended under ClipStack repeat-infringer policy.",
          targetUserId,
        ],
      );
      return NextResponse.json({ user: updated.rows[0] });
    }

    const updated = await pool.query(
      `UPDATE users
       SET suspended_at = NULL,
           suspension_reason = NULL
       WHERE id = $1
       RETURNING id, email, valid_infringement_count, repeat_infringer_flagged_at, suspended_at, suspension_reason`,
      [targetUserId],
    );
    return NextResponse.json({ user: updated.rows[0] });
  } catch (err) {
    console.error("[POST /api/admin/users/[id]/suspend]", err);
    return NextResponse.json(
      { error: "Failed to update user suspension status" },
      { status: 500 },
    );
  }
}

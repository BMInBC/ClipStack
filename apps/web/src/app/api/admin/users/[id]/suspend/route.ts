import { NextResponse } from "next/server";
import { adminUserSuspendSchema, isAdminEmail } from "@clipstack/shared";
import { nowIso } from "@clipstack/shared/firestore";
import { writeAdminAuditLog } from "@/lib/admin-audit";
import { requireAdminUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";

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

    const userRef = db.collection(COLLECTIONS.users).doc(targetUserId);
    const snap = await userRef.get();
    if (!snap.exists) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }
    const targetUser = snap.data() as Record<string, unknown>;
    const email = String(targetUser.email ?? "");

    if (isAdminEmail(email)) {
      return NextResponse.json(
        { error: "Cannot suspend an administrator account." },
        { status: 400 },
      );
    }

    const patch: Record<string, unknown> =
      parsed.data.action === "suspend"
        ? {
            suspended_at:
              typeof targetUser.suspended_at === "string"
                ? targetUser.suspended_at
                : nowIso(),
            suspension_reason:
              parsed.data.reason ||
              "Suspended under ClipStack repeat-infringer policy.",
          }
        : {
            suspended_at: null,
            suspension_reason: null,
          };

    await userRef.update(patch);
    await writeAdminAuditLog({
      action:
        parsed.data.action === "suspend" ? "user_suspend" : "user_unsuspend",
      adminUserId: auth.user.id,
      adminEmail: auth.user.email,
      targetType: "user",
      targetId: snap.id,
      targetLabel: email,
      reason:
        parsed.data.action === "suspend"
          ? String(patch.suspension_reason ?? "")
          : "Account unsuspended by admin",
    });

    return NextResponse.json({
      user: {
        id: snap.id,
        email,
        valid_infringement_count: Number(targetUser.valid_infringement_count ?? 0) || 0,
        repeat_infringer_flagged_at:
          (targetUser.repeat_infringer_flagged_at as string | null | undefined) ?? null,
        suspended_at: patch.suspended_at,
        suspension_reason: patch.suspension_reason,
      },
    });
  } catch (err) {
    console.error("[POST /api/admin/users/[id]/suspend]", err);
    return NextResponse.json(
      { error: "Failed to update user suspension status" },
      { status: 500 },
    );
  }
}

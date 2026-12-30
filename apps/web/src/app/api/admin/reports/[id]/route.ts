import { NextResponse } from "next/server";
import {
  adminReportUpdateSchema,
  getImportConfig,
  shouldFlagRepeatInfringer,
} from "@clipstack/shared";
import { nowIso } from "@clipstack/shared/firestore";
import { writeAdminAuditLog } from "@/lib/admin-audit";
import { requireAdminUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAdminUser(request);
    if (auth.response) return auth.response;

    const { id } = await context.params;
    const body = (await request.json()) as unknown;
    const parsed = adminReportUpdateSchema.safeParse(body);
    if (!parsed.success) {
      const firstErr =
        parsed.error.issues[0]?.message || "Invalid report update payload";
      return NextResponse.json({ error: firstErr }, { status: 400 });
    }

    const ref = db.collection(COLLECTIONS.contentReports).doc(id);
    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return null;
      const existing = snap.data() as Record<string, unknown>;
      const ts = nowIso();
      const patch: Record<string, unknown> = {
        status: parsed.data.status,
        resolved_by: auth.user.id,
        resolved_at: ts,
      };
      if (parsed.data.adminNotes !== undefined) {
        patch.admin_notes = parsed.data.adminNotes;
      }
      tx.update(ref, patch);

      const reportedUserId =
        typeof existing.reported_user_id === "string" && existing.reported_user_id
          ? existing.reported_user_id
          : null;
      if (
        parsed.data.status === "valid_removed" &&
        existing.status !== "valid_removed" &&
        reportedUserId
      ) {
        const cfg = getImportConfig();
        const userRef = db.collection(COLLECTIONS.users).doc(reportedUserId);
        const userSnap = await tx.get(userRef);
        if (userSnap.exists) {
          const u = userSnap.data() as Record<string, unknown>;
          const nextCount = (Number(u.valid_infringement_count ?? 0) || 0) + 1;
          const userPatch: Record<string, unknown> = {
            valid_infringement_count: nextCount,
          };
          if (
            shouldFlagRepeatInfringer(nextCount, cfg.repeatInfringerThreshold) &&
            !u.repeat_infringer_flagged_at
          ) {
            userPatch.repeat_infringer_flagged_at = ts;
          }
          tx.update(userRef, userPatch);
        }
      }

      return { id: snap.id, ...existing, ...patch };
    });

    if (!result) {
      return NextResponse.json({ error: "Report not found" }, { status: 404 });
    }

    await writeAdminAuditLog({
      action:
        parsed.data.status === "valid_removed"
          ? "report_strike"
          : "report_dismissed",
      adminUserId: auth.user.id,
      adminEmail: auth.user.email,
      targetType: "report",
      targetId: id,
      targetLabel: String(
        (result as Record<string, unknown>).content_reference ?? id,
      ),
      reason: parsed.data.adminNotes ?? null,
      metadata: {
        reportedUserId:
          (result as Record<string, unknown>).reported_user_id ?? null,
        status: parsed.data.status,
      },
    });

    return NextResponse.json({ report: result });
  } catch (err) {
    console.error("[PATCH /api/admin/reports/[id]]", err);
    return NextResponse.json(
      { error: "Failed to update report" },
      { status: 500 },
    );
  }
}

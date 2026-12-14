import { NextResponse } from "next/server";
import {
  adminReportUpdateSchema,
  getImportConfig,
  shouldFlagRepeatInfringer,
} from "@clipstack/shared";
import { requireAdminUser } from "@/lib/auth";
import { pool } from "@/lib/db";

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
      return NextResponse.json(
        { error: "Invalid report update payload" },
        { status: 400 },
      );
    }

    const existingRes = await pool.query<{
      id: string;
      status: string;
      reported_user_id: string | null;
    }>(
      "SELECT id, status, reported_user_id FROM content_reports WHERE id = $1 LIMIT 1",
      [id],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      return NextResponse.json({ error: "Report not found" }, { status: 404 });
    }

    const updateRes = await pool.query(
      `UPDATE content_reports
       SET status = $1,
           admin_notes = COALESCE($2, admin_notes),
           resolved_by = $3,
           resolved_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [parsed.data.status, parsed.data.adminNotes ?? null, auth.user.id, id],
    );

    if (
      parsed.data.status === "valid_removed" &&
      existing.status !== "valid_removed" &&
      existing.reported_user_id
    ) {
      const cfg = getImportConfig();
      const userRes = await pool.query<{
        valid_infringement_count: number;
        repeat_infringer_flagged_at: string | null;
      }>(
        `UPDATE users
         SET valid_infringement_count = valid_infringement_count + 1
         WHERE id = $1
         RETURNING valid_infringement_count, repeat_infringer_flagged_at`,
        [existing.reported_user_id],
      );
      const u = userRes.rows[0];
      if (
        u &&
        shouldFlagRepeatInfringer(
          u.valid_infringement_count,
          cfg.repeatInfringerThreshold,
        ) &&
        !u.repeat_infringer_flagged_at
      ) {
        await pool.query(
          "UPDATE users SET repeat_infringer_flagged_at = NOW() WHERE id = $1",
          [existing.reported_user_id],
        );
      }
    }

    return NextResponse.json({ report: updateRes.rows[0] });
  } catch (err) {
    console.error("[PATCH /api/admin/reports/[id]]", err);
    return NextResponse.json(
      { error: "Failed to update report" },
      { status: 500 },
    );
  }
}

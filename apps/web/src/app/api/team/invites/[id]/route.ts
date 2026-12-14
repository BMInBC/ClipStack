import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import { getUserPlanAndCreditSummary } from "@/lib/workspace";

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const summary = await getUserPlanAndCreditSummary(auth.user.id);
    if (!summary.team || summary.team.role !== "owner") {
      return NextResponse.json(
        { error: "Only the team owner can revoke invites." },
        { status: 403 },
      );
    }

    const { id } = await context.params;
    const res = await pool.query<{ id: string }>(
      `UPDATE team_invites
       SET status = 'revoked'
       WHERE id = $1 AND team_id = $2 AND status = 'pending'
       RETURNING id`,
      [id, summary.team.id],
    );

    if (!res.rows[0]) {
      return NextResponse.json(
        { error: "Pending invite not found" },
        { status: 404 },
      );
    }

    return NextResponse.json({ revokedId: id });
  } catch (err) {
    console.error("[DELETE /api/team/invites/[id]]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to revoke invite" },
      { status: 500 },
    );
  }
}

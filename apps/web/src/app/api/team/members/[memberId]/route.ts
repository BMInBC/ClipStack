import { NextResponse } from "next/server";
import { teamMemberUpdateSchema } from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import { getUserPlanAndCreditSummary } from "@/lib/workspace";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ memberId: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const summary = await getUserPlanAndCreditSummary(auth.user.id);
    if (!summary.team || summary.team.role !== "owner") {
      return NextResponse.json(
        { error: "Only the team owner can manage team members." },
        { status: 403 },
      );
    }

    const { memberId } = await context.params;
    const body = (await request.json()) as unknown;
    const parsed = teamMemberUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid member update payload", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const setClauses: string[] = [];
    const values: unknown[] = [];

    if (parsed.data.role !== undefined) {
      values.push(parsed.data.role);
      setClauses.push(`role = $${values.length}`);
    }
    if (parsed.data.monthly_credit_cap !== undefined) {
      values.push(parsed.data.monthly_credit_cap);
      setClauses.push(`monthly_credit_cap = $${values.length}`);
    }

    if (setClauses.length === 0) {
      return NextResponse.json(
        { error: "No valid fields to update" },
        { status: 400 },
      );
    }

    const targetRes = await pool.query<{ user_id: string; role: string }>(
      "SELECT user_id, role FROM team_members WHERE id = $1 AND team_id = $2",
      [memberId, summary.team.id],
    );
    const target = targetRes.rows[0];
    if (!target) {
      return NextResponse.json({ error: "Member not found" }, { status: 404 });
    }
    if (
      parsed.data.role !== undefined &&
      target.user_id === summary.team.owner_user_id
    ) {
      return NextResponse.json(
        { error: "The team owner's role cannot be changed." },
        { status: 400 },
      );
    }

    values.push(memberId, summary.team.id);
    const res = await pool.query(
      `UPDATE team_members
       SET ${setClauses.join(", ")}
       WHERE id = $${values.length - 1} AND team_id = $${values.length}
       RETURNING id, user_id, role, monthly_credit_cap`,
      values,
    );

    if (!res.rows[0]) {
      return NextResponse.json({ error: "Member not found" }, { status: 404 });
    }

    return NextResponse.json({ member: res.rows[0] });
  } catch (err) {
    console.error("[PATCH /api/team/members/[memberId]]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to update member" },
      { status: 500 },
    );
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ memberId: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const summary = await getUserPlanAndCreditSummary(auth.user.id);
    if (!summary.team || summary.team.role !== "owner") {
      return NextResponse.json(
        { error: "Only the team owner can remove members." },
        { status: 403 },
      );
    }

    const { memberId } = await context.params;
    const targetRes = await pool.query<{ user_id: string; role: string }>(
      "SELECT user_id, role FROM team_members WHERE id = $1 AND team_id = $2",
      [memberId, summary.team.id],
    );
    const target = targetRes.rows[0];
    if (!target) {
      return NextResponse.json({ error: "Member not found" }, { status: 404 });
    }
    if (target.user_id === summary.team.owner_user_id) {
      return NextResponse.json(
        { error: "The team owner cannot be removed." },
        { status: 400 },
      );
    }

    await pool.query("DELETE FROM team_members WHERE id = $1", [memberId]);
    return NextResponse.json({ removedId: memberId });
  } catch (err) {
    console.error("[DELETE /api/team/members/[memberId]]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to remove member" },
      { status: 500 },
    );
  }
}

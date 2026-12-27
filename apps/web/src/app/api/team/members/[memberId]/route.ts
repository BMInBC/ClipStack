import { NextResponse } from "next/server";
import { teamMemberUpdateSchema } from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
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

    const patch: Record<string, unknown> = {};
    if (parsed.data.role !== undefined) patch.role = parsed.data.role;
    if (parsed.data.monthly_credit_cap !== undefined) {
      patch.monthly_credit_cap = parsed.data.monthly_credit_cap;
    }

    if (Object.keys(patch).length === 0) {
      return NextResponse.json(
        { error: "No valid fields to update" },
        { status: 400 },
      );
    }

    const ref = db.collection(COLLECTIONS.teamMembers).doc(memberId);
    const snap = await ref.get();
    if (!snap.exists || snap.data()?.team_id !== summary.team.id) {
      return NextResponse.json({ error: "Member not found" }, { status: 404 });
    }
    const target = snap.data() as Record<string, unknown>;
    if (
      parsed.data.role !== undefined &&
      target.user_id === summary.team.owner_user_id
    ) {
      return NextResponse.json(
        { error: "The team owner's role cannot be changed." },
        { status: 400 },
      );
    }

    await ref.update(patch);
    return NextResponse.json({
      member: {
        id: snap.id,
        user_id: target.user_id,
        role: patch.role ?? target.role,
        monthly_credit_cap:
          "monthly_credit_cap" in patch
            ? patch.monthly_credit_cap
            : target.monthly_credit_cap ?? null,
      },
    });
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
    const ref = db.collection(COLLECTIONS.teamMembers).doc(memberId);
    const snap = await ref.get();
    if (!snap.exists || snap.data()?.team_id !== summary.team.id) {
      return NextResponse.json({ error: "Member not found" }, { status: 404 });
    }
    if (snap.data()?.user_id === summary.team.owner_user_id) {
      return NextResponse.json(
        { error: "The team owner cannot be removed." },
        { status: 400 },
      );
    }

    await ref.delete();
    return NextResponse.json({ removedId: memberId });
  } catch (err) {
    console.error("[DELETE /api/team/members/[memberId]]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to remove member" },
      { status: 500 },
    );
  }
}

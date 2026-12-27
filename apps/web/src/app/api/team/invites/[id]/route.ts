import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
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
    const ref = db.collection(COLLECTIONS.teamInvites).doc(id);
    const snap = await ref.get();
    if (!snap.exists) {
      return NextResponse.json(
        { error: "Pending invite not found" },
        { status: 404 },
      );
    }
    const d = snap.data() as Record<string, unknown>;
    if (d.team_id !== summary.team.id || d.status !== "pending") {
      return NextResponse.json(
        { error: "Pending invite not found" },
        { status: 404 },
      );
    }

    await ref.update({ status: "revoked" });
    return NextResponse.json({ revokedId: id });
  } catch (err) {
    console.error("[DELETE /api/team/invites/[id]]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to revoke invite" },
      { status: 500 },
    );
  }
}

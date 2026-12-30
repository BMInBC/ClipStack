import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import { buildTeamInviteUrl, sendTeamInviteEmail } from "@/lib/email";
import { isTeamInviteExpired } from "@/lib/team-invites";
import { getUserPlanAndCreditSummary } from "@/lib/workspace";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const summary = await getUserPlanAndCreditSummary(auth.user.id);
    if (!summary.team || summary.team.role !== "owner") {
      return NextResponse.json(
        { error: "Only the team owner can resend invites." },
        { status: 403 },
      );
    }

    const { id } = await context.params;
    const ref = db.collection(COLLECTIONS.teamInvites).doc(id);
    const snap = await ref.get();
    if (!snap.exists || snap.data()?.team_id !== summary.team.id) {
      return NextResponse.json({ error: "Invite not found" }, { status: 404 });
    }

    const invite = snap.data() as Record<string, unknown>;
    if (invite.status !== "pending") {
      return NextResponse.json(
        { error: "Only pending invites can be resent." },
        { status: 409 },
      );
    }
    if (isTeamInviteExpired(invite)) {
      await ref.update({ status: "expired" }).catch(() => {});
      return NextResponse.json(
        { error: "This invite has expired. Send a new invite instead." },
        { status: 410 },
      );
    }

    const email = String(invite.email ?? "").trim().toLowerCase();
    const token = String(invite.token ?? "").trim();
    const role = String(invite.role ?? "editor");
    if (!email || !token) {
      return NextResponse.json(
        { error: "Invite record is incomplete." },
        { status: 400 },
      );
    }

    const inviteUrl = buildTeamInviteUrl(token, request);
    const emailResult = await sendTeamInviteEmail({
      to: email,
      teamName: summary.team.name,
      inviterEmail: auth.user.email,
      role,
      inviteUrl,
    });

    if (!emailResult.ok) {
      return NextResponse.json(
        {
          error: emailResult.error,
          inviteUrl,
          emailSent: false,
        },
        { status: 502 },
      );
    }

    return NextResponse.json({
      inviteUrl,
      emailSent: true,
      emailError: null,
    });
  } catch (err) {
    console.error("[POST /api/team/invites/[id]/resend]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to resend invite" },
      { status: 500 },
    );
  }
}

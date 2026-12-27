import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import {
  evaluateSeatCap,
  hasPlanFeature,
  teamInviteSchema,
} from "@clipstack/shared";
import { getDocsByIds, newId, nowIso } from "@clipstack/shared/firestore";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import { getUserPlanAndCreditSummary } from "@/lib/workspace";

export async function POST(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const summary = await getUserPlanAndCreditSummary(auth.user.id);
    if (!hasPlanFeature(summary.planTier, "team_workspace")) {
      return NextResponse.json(
        { error: "Team invites require Starter or Pro plan." },
        { status: 403 },
      );
    }

    if (!summary.team) {
      return NextResponse.json(
        { error: "Create a team workspace first before inviting members." },
        { status: 400 },
      );
    }

    if (summary.team.role !== "owner") {
      return NextResponse.json(
        { error: "Only the team owner can send invites." },
        { status: 403 },
      );
    }

    const body = (await request.json()) as unknown;
    const parsed = teamInviteSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid invite request", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const normalizedEmail = parsed.data.email.trim().toLowerCase();
    const teamId = summary.team.id;

    const [membersSnap, invitesSnap] = await Promise.all([
      db.collection(COLLECTIONS.teamMembers).where("team_id", "==", teamId).get(),
      db
        .collection(COLLECTIONS.teamInvites)
        .where("team_id", "==", teamId)
        .where("status", "==", "pending")
        .get(),
    ]);

    const memberUserIds = membersSnap.docs.map((d) => String(d.data().user_id ?? ""));
    const usersMap = await getDocsByIds<{ email?: string }>(
      db,
      COLLECTIONS.users,
      memberUserIds,
    );

    const alreadyMember = memberUserIds.some(
      (uid) => String(usersMap.get(uid)?.email ?? "").toLowerCase() === normalizedEmail,
    );
    if (alreadyMember) {
      return NextResponse.json(
        { error: "This email is already a member of the team." },
        { status: 409 },
      );
    }

    const dupInvite = invitesSnap.docs.some(
      (d) => String(d.data().email ?? "").toLowerCase() === normalizedEmail,
    );
    if (dupInvite) {
      return NextResponse.json(
        { error: "A pending invite already exists for this email." },
        { status: 409 },
      );
    }

    const seatCheck = evaluateSeatCap({
      planTier: summary.planTier,
      extraSeats: summary.extraSeats,
      currentSeatsUsed: membersSnap.size + invitesSnap.size,
    });

    if (!seatCheck.allowed) {
      return NextResponse.json({ error: seatCheck.reason }, { status: 403 });
    }

    const inviteId = newId();
    const invite = {
      id: inviteId,
      team_id: teamId,
      email: normalizedEmail,
      role: parsed.data.role,
      invited_by: auth.user.id,
      token: randomBytes(16).toString("hex"),
      status: "pending",
      created_at: nowIso(),
    };
    await db.collection(COLLECTIONS.teamInvites).doc(inviteId).set(invite);

    return NextResponse.json(
      {
        invite: {
          id: invite.id,
          email: invite.email,
          role: invite.role,
          token: invite.token,
          status: invite.status,
          created_at: invite.created_at,
        },
      },
      { status: 201 },
    );
  } catch (err) {
    console.error("[POST /api/team/invites]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to create invite" },
      { status: 500 },
    );
  }
}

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
import { buildTeamInviteUrl, sendTeamInviteEmail } from "@/lib/email";
import {
  computeInviteExpiresAtIso,
  isTeamInviteExpired,
} from "@/lib/team-invites";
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

    const txResult = await db.runTransaction(async (tx) => {
      const [membersSnap, invitesSnap, ownerSnap] = await Promise.all([
        tx.get(
          db.collection(COLLECTIONS.teamMembers).where("team_id", "==", teamId),
        ),
        tx.get(
          db
            .collection(COLLECTIONS.teamInvites)
            .where("team_id", "==", teamId)
            .where("status", "==", "pending"),
        ),
        tx.get(db.collection(COLLECTIONS.users).doc(summary.billingOwnerId)),
      ]);

      const memberUserIds = membersSnap.docs.map((d) =>
        String(d.data().user_id ?? ""),
      );
      const userSnaps = await Promise.all(
        memberUserIds
          .filter(Boolean)
          .map((uid) => tx.get(db.collection(COLLECTIONS.users).doc(uid))),
      );
      const alreadyMember = userSnaps.some(
        (u) =>
          u.exists &&
          String(u.data()?.email ?? "").toLowerCase() === normalizedEmail,
      );
      if (alreadyMember) {
        return {
          status: 409 as const,
          error: "This email is already a member of the team.",
        };
      }

      const activePendingDocs = invitesSnap.docs.filter(
        (d) => !isTeamInviteExpired(d.data() as Record<string, unknown>),
      );

      const dupInvite = activePendingDocs.some(
        (d) => String(d.data().email ?? "").toLowerCase() === normalizedEmail,
      );
      if (dupInvite) {
        return {
          status: 409 as const,
          error: "A pending invite already exists for this email.",
        };
      }

      const ownerData = (ownerSnap.data() ?? {}) as Record<string, unknown>;
      const liveExtraSeats = Math.max(
        0,
        Number(ownerData.extra_seats ?? summary.extraSeats) || 0,
      );
      const seatCheck = evaluateSeatCap({
        planTier: summary.planTier,
        extraSeats: liveExtraSeats,
        currentSeatsUsed: membersSnap.size + activePendingDocs.length,
      });

      if (!seatCheck.allowed) {
        return {
          status: 403 as const,
          error: seatCheck.reason || "Team seat cap reached.",
        };
      }

      const inviteId = newId();
      const createdAt = nowIso();
      const invite = {
        id: inviteId,
        team_id: teamId,
        email: normalizedEmail,
        role: parsed.data.role,
        invited_by: auth.user.id,
        token: randomBytes(16).toString("hex"),
        status: "pending",
        created_at: createdAt,
        expires_at: computeInviteExpiresAtIso(),
      };
      tx.set(db.collection(COLLECTIONS.teamInvites).doc(inviteId), invite);
      return { status: 201 as const, invite };
    });

    if (txResult.status !== 201) {
      return NextResponse.json(
        { error: txResult.error },
        { status: txResult.status },
      );
    }

    const { invite } = txResult;
    const inviteUrl = buildTeamInviteUrl(invite.token, request);
    const emailResult = await sendTeamInviteEmail({
      to: invite.email,
      teamName: summary.team.name,
      inviterEmail: auth.user.email,
      role: invite.role,
      inviteUrl,
    });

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
        inviteUrl,
        emailSent: emailResult.ok,
        emailError: emailResult.ok ? null : emailResult.error,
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

import { NextResponse } from "next/server";
import { z } from "zod";
import {
  evaluateSeatCap,
  resolveUserSubscriptionEntitlement,
} from "@clipstack/shared";
import { newId, nowIso } from "@clipstack/shared/firestore";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import { isTeamInviteExpired } from "@/lib/team-invites";

const acceptSchema = z.object({
  token: z.string().trim().min(4).max(128),
});

export async function POST(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const body = (await request.json()) as unknown;
    const parsed = acceptSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Valid invite token is required" },
        { status: 400 },
      );
    }

    const result = await db.runTransaction(async (tx) => {
      const invSnap = await tx.get(
        db
          .collection(COLLECTIONS.teamInvites)
          .where("token", "==", parsed.data.token)
          .limit(1),
      );
      if (invSnap.empty) {
        return { status: 404 as const, error: "Invite not found or no longer pending" };
      }
      const invDoc = invSnap.docs[0]!;
      const invite = invDoc.data() as Record<string, unknown>;
      if (invite.status === "accepted") {
        return {
          status: 409 as const,
          code: "INVITE_USED" as const,
          error: "This invite has already been used.",
        };
      }
      if (invite.status === "revoked") {
        return {
          status: 410 as const,
          code: "INVITE_REVOKED" as const,
          error: "This invite was revoked by the team owner.",
        };
      }
      if (invite.status === "expired") {
        return {
          status: 410 as const,
          code: "INVITE_EXPIRED" as const,
          error: "This invite has expired. Ask your team owner to send a new invite.",
        };
      }
      if (invite.status !== "pending") {
        return {
          status: 404 as const,
          code: "INVITE_NOT_FOUND" as const,
          error: "Invite not found or no longer pending.",
        };
      }
      if (isTeamInviteExpired(invite)) {
        tx.update(invDoc.ref, { status: "expired" });
        return {
          status: 410 as const,
          error: "This invite has expired. Ask your team owner to send a new invite.",
        };
      }
      if (
        String(invite.email ?? "").toLowerCase() !==
        auth.user.email.toLowerCase()
      ) {
        return {
          status: 403 as const,
          error: "This invite belongs to a different email address.",
        };
      }

      const teamId = String(invite.team_id ?? "");
      const teamSnap = await tx.get(db.collection(COLLECTIONS.teams).doc(teamId));
      if (!teamSnap.exists) {
        return { status: 404 as const, error: "Team not found" };
      }
      const ownerId = String(teamSnap.data()?.owner_user_id ?? "");
      const ownerSnap = await tx.get(db.collection(COLLECTIONS.users).doc(ownerId));
      const owner = (ownerSnap.data() ?? {}) as Record<string, unknown>;

      const membersSnap = await tx.get(
        db.collection(COLLECTIONS.teamMembers).where("team_id", "==", teamId),
      );
      const ownerEntitlement = resolveUserSubscriptionEntitlement(owner);
      const seatCheck = evaluateSeatCap({
        planTier: ownerEntitlement.effectivePlanTier,
        extraSeats: Number(owner.extra_seats ?? 0) || 0,
        currentSeatsUsed: membersSnap.size,
      });

      if (!seatCheck.allowed) {
        return {
          status: 403 as const,
          error: seatCheck.reason || "Team seat cap reached.",
        };
      }

      const alreadyMember = membersSnap.docs.some(
        (d) => d.data().user_id === auth.user.id,
      );
      if (!alreadyMember) {
        const memberId = newId();
        tx.set(db.collection(COLLECTIONS.teamMembers).doc(memberId), {
          id: memberId,
          team_id: teamId,
          user_id: auth.user.id,
          role: String(invite.role ?? "editor"),
          monthly_credit_cap: null,
          created_at: nowIso(),
        });
      }

      const memberUserRef = db.collection(COLLECTIONS.users).doc(auth.user.id);
      const memberUserSnap = await tx.get(memberUserRef);
      const existingNotice = memberUserSnap.data()?.removed_team_notice as
        | Record<string, unknown>
        | undefined;
      if (existingNotice && String(existingNotice.team_id ?? "") === teamId) {
        tx.update(memberUserRef, { removed_team_notice: null });
      }

      tx.update(invDoc.ref, { status: "accepted" });
      return {
        status: 200 as const,
        teamId,
        role: String(invite.role ?? "editor"),
      };
    });

    if (result.status !== 200) {
      return NextResponse.json(
        { error: result.error },
        { status: result.status },
      );
    }

    return NextResponse.json({
      teamId: result.teamId,
      role: result.role,
    });
  } catch (err) {
    console.error("[POST /api/team/invites/accept]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to accept invite" },
      { status: 500 },
    );
  }
}

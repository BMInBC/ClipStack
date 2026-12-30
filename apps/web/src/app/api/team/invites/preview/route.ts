import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import {
  formatInviteRoleLabel,
  isTeamInviteExpired,
  maskEmailForPreview,
} from "@/lib/team-invites";

export type InvitePreviewStatus =
  | "pending"
  | "wrong_account"
  | "expired"
  | "revoked"
  | "accepted"
  | "not_found";

/**
 * Strictly read-only invite lookup for `/invite/[token]`.
 * Never mutates Firestore and NEVER accepts an invite on GET.
 */
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const token = url.searchParams.get("token")?.trim() ?? "";
    if (!token || token.length < 4 || token.length > 128) {
      return NextResponse.json(
        { status: "not_found" satisfies InvitePreviewStatus },
        { status: 200 },
      );
    }

    const [invSnap, signedInUser] = await Promise.all([
      db
        .collection(COLLECTIONS.teamInvites)
        .where("token", "==", token)
        .limit(1)
        .get(),
      getAuthenticatedUser(request).catch(() => null),
    ]);

    if (invSnap.empty) {
      return NextResponse.json(
        {
          status: "not_found" satisfies InvitePreviewStatus,
          signedInEmail: signedInUser?.email ?? null,
        },
        { status: 200 },
      );
    }

    const invite = invSnap.docs[0]!.data() as Record<string, unknown>;
    const rawStatus = String(invite.status ?? "");
    const teamId = String(invite.team_id ?? "");
    const invitedEmail = String(invite.email ?? "").trim().toLowerCase();
    const role = String(invite.role ?? "editor");

    let teamName = "Team Workspace";
    let inviterEmail: string | null = null;
    if (teamId) {
      const teamSnap = await db.collection(COLLECTIONS.teams).doc(teamId).get();
      if (teamSnap.exists) {
        const teamData = teamSnap.data() as Record<string, unknown>;
        if (typeof teamData.name === "string" && teamData.name.trim()) {
          teamName = teamData.name.trim();
        }
        const ownerId = String(teamData.owner_user_id ?? "");
        if (ownerId) {
          const ownerSnap = await db
            .collection(COLLECTIONS.users)
            .doc(ownerId)
            .get();
          if (ownerSnap.exists) {
            const ownerEmail = String(ownerSnap.data()?.email ?? "").trim();
            if (ownerEmail) inviterEmail = ownerEmail;
          }
        }
      }
    }

    const basePayload = {
      teamName,
      inviterEmail,
      role,
      roleLabel: formatInviteRoleLabel(role),
      invitedEmailHint: maskEmailForPreview(invitedEmail),
      signedInEmail: signedInUser?.email ?? null,
      expiresAt:
        typeof invite.expires_at === "string" ? invite.expires_at : null,
    };

    if (rawStatus === "accepted") {
      return NextResponse.json({
        status: "accepted" satisfies InvitePreviewStatus,
        ...basePayload,
      });
    }
    if (rawStatus === "revoked") {
      return NextResponse.json({
        status: "revoked" satisfies InvitePreviewStatus,
        ...basePayload,
      });
    }
    if (rawStatus === "expired" || isTeamInviteExpired(invite)) {
      return NextResponse.json({
        status: "expired" satisfies InvitePreviewStatus,
        ...basePayload,
      });
    }
    if (rawStatus !== "pending") {
      return NextResponse.json({
        status: "not_found" satisfies InvitePreviewStatus,
        signedInEmail: signedInUser?.email ?? null,
      });
    }

    if (
      signedInUser &&
      signedInUser.email.trim().toLowerCase() !== invitedEmail
    ) {
      return NextResponse.json({
        status: "wrong_account" satisfies InvitePreviewStatus,
        ...basePayload,
      });
    }

    return NextResponse.json({
      status: "pending" satisfies InvitePreviewStatus,
      ...basePayload,
      emailMatchesSignedInUser: Boolean(
        signedInUser &&
          signedInUser.email.trim().toLowerCase() === invitedEmail,
      ),
    });
  } catch (err) {
    console.error("[GET /api/team/invites/preview]", err);
    return NextResponse.json(
      { error: "Could not load invite details. Please try again." },
      { status: 500 },
    );
  }
}

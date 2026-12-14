import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import {
  evaluateSeatCap,
  hasPlanFeature,
  teamInviteSchema,
} from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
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

    const [memberCountRes, inviteCountRes, dupMemberRes, dupInviteRes] =
      await Promise.all([
        pool.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM team_members WHERE team_id = $1",
          [summary.team.id],
        ),
        pool.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM team_invites WHERE team_id = $1 AND status = 'pending'",
          [summary.team.id],
        ),
        pool.query<{ id: string }>(
          `SELECT tm.id
           FROM team_members tm
           JOIN users u ON u.id = tm.user_id
           WHERE tm.team_id = $1 AND LOWER(u.email) = LOWER($2)
           LIMIT 1`,
          [summary.team.id, normalizedEmail],
        ),
        pool.query<{ id: string }>(
          `SELECT id
           FROM team_invites
           WHERE team_id = $1 AND LOWER(email) = LOWER($2) AND status = 'pending'
           LIMIT 1`,
          [summary.team.id, normalizedEmail],
        ),
      ]);

    if (dupMemberRes.rows[0]) {
      return NextResponse.json(
        { error: "This email is already a member of the team." },
        { status: 409 },
      );
    }

    if (dupInviteRes.rows[0]) {
      return NextResponse.json(
        { error: "A pending invite already exists for this email." },
        { status: 409 },
      );
    }

    const currentSeatsUsed =
      (Number.parseInt(memberCountRes.rows[0]?.cnt ?? "0", 10) || 0) +
      (Number.parseInt(inviteCountRes.rows[0]?.cnt ?? "0", 10) || 0);

    const seatCheck = evaluateSeatCap({
      planTier: summary.planTier,
      extraSeats: summary.extraSeats,
      currentSeatsUsed,
    });

    if (!seatCheck.allowed) {
      return NextResponse.json(
        { error: seatCheck.reason },
        { status: 403 },
      );
    }

    const token = randomBytes(16).toString("hex");
    const inviteRes = await pool.query<{
      id: string;
      email: string;
      role: string;
      token: string;
      status: string;
      created_at: string;
    }>(
      `INSERT INTO team_invites (team_id, email, role, invited_by, token, status)
       VALUES ($1, $2, $3, $4, $5, 'pending')
       RETURNING id, email, role, token, status, created_at`,
      [summary.team.id, normalizedEmail, parsed.data.role, auth.user.id, token],
    );

    return NextResponse.json({ invite: inviteRes.rows[0] }, { status: 201 });
  } catch (err) {
    console.error("[POST /api/team/invites]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to create invite" },
      { status: 500 },
    );
  }
}

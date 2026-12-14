import { NextResponse } from "next/server";
import { z } from "zod";
import { evaluateSeatCap, normalizePlanTier } from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import { ensureAppSchema } from "@/lib/schema";

const acceptSchema = z.object({
  token: z.string().trim().min(4).max(128),
});

export async function POST(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    await ensureAppSchema();
    const body = (await request.json()) as unknown;
    const parsed = acceptSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Valid invite token is required" },
        { status: 400 },
      );
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const invRes = await client.query<{
        id: string;
        team_id: string;
        email: string;
        role: string;
        status: string;
        owner_plan_tier: string;
        owner_extra_seats: number;
      }>(
        `SELECT ti.id, ti.team_id, ti.email, ti.role, ti.status,
                u.plan_tier AS owner_plan_tier,
                u.extra_seats AS owner_extra_seats
         FROM team_invites ti
         JOIN teams t ON t.id = ti.team_id
         JOIN users u ON u.id = t.owner_user_id
         WHERE ti.token = $1
         FOR UPDATE`,
        [parsed.data.token],
      );

      const invite = invRes.rows[0];
      if (!invite || invite.status !== "pending") {
        await client.query("ROLLBACK");
        return NextResponse.json(
          { error: "Invite not found or no longer pending" },
          { status: 404 },
        );
      }

      if (invite.email.toLowerCase() !== auth.user.email.toLowerCase()) {
        await client.query("ROLLBACK");
        return NextResponse.json(
          { error: "This invite belongs to a different email address." },
          { status: 403 },
        );
      }

      const memberCountRes = await client.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM team_members WHERE team_id = $1",
        [invite.team_id],
      );
      const currentMembers =
        Number.parseInt(memberCountRes.rows[0]?.cnt ?? "0", 10) || 0;

      const seatCheck = evaluateSeatCap({
        planTier: normalizePlanTier(invite.owner_plan_tier),
        extraSeats: invite.owner_extra_seats,
        currentSeatsUsed: currentMembers,
      });

      if (!seatCheck.allowed) {
        await client.query("ROLLBACK");
        return NextResponse.json(
          { error: seatCheck.reason },
          { status: 403 },
        );
      }

      await client.query(
        `INSERT INTO team_members (team_id, user_id, role)
         VALUES ($1, $2, $3)
         ON CONFLICT (team_id, user_id) DO NOTHING`,
        [invite.team_id, auth.user.id, invite.role],
      );

      await client.query(
        "UPDATE team_invites SET status = 'accepted' WHERE id = $1",
        [invite.id],
      );

      await client.query("COMMIT");
      return NextResponse.json({
        teamId: invite.team_id,
        role: invite.role,
      });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error("[POST /api/team/invites/accept]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to accept invite" },
      { status: 500 },
    );
  }
}

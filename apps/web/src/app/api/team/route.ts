import { NextResponse } from "next/server";
import {
  getCurrentPeriodKey,
  hasPlanFeature,
  teamCreateSchema,
} from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import { ensureAppSchema } from "@/lib/schema";
import { getUserPlanAndCreditSummary } from "@/lib/workspace";

export async function GET(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    await ensureAppSchema();
    const summary = await getUserPlanAndCreditSummary(auth.user.id);
    const periodKey = getCurrentPeriodKey();

    let members: Array<{
      id: string;
      user_id: string;
      email: string;
      role: string;
      monthly_credit_cap: number | null;
      used_credits_this_month: number;
      created_at: string;
    }> = [];

    let invites: Array<{
      id: string;
      email: string;
      role: string;
      token: string;
      status: string;
      created_at: string;
    }> = [];

    if (summary.team) {
      const [mRes, iRes] = await Promise.all([
        pool.query<{
          id: string;
          user_id: string;
          email: string;
          role: string;
          monthly_credit_cap: number | null;
          used_credits_this_month: string;
          created_at: string;
        }>(
          `SELECT tm.id,
                  tm.user_id,
                  u.email,
                  tm.role,
                  tm.monthly_credit_cap,
                  COALESCE(SUM(CASE WHEN cl.amount < 0 OR cl.reason = 'analysis_refund' THEN -cl.amount ELSE 0 END), 0)::text AS used_credits_this_month,
                  tm.created_at
           FROM team_members tm
           JOIN users u ON u.id = tm.user_id
           LEFT JOIN credit_ledger cl
             ON cl.team_id = tm.team_id
            AND cl.user_id = tm.user_id
            AND cl.period_key = $2
           WHERE tm.team_id = $1
           GROUP BY tm.id, u.email
           ORDER BY (tm.role = 'owner') DESC, tm.created_at ASC`,
          [summary.team.id, periodKey],
        ),
        pool.query<{
          id: string;
          email: string;
          role: string;
          token: string;
          status: string;
          created_at: string;
        }>(
          `SELECT id, email, role, token, status, created_at
           FROM team_invites
           WHERE team_id = $1 AND status = 'pending'
           ORDER BY created_at DESC`,
          [summary.team.id],
        ),
      ]);

      members = mRes.rows.map((r) => ({
        ...r,
        used_credits_this_month:
          Number.parseInt(r.used_credits_this_month, 10) || 0,
      }));
      invites = iRes.rows;
    }

    const incomingInvitesRes = await pool.query<{
      id: string;
      team_id: string;
      team_name: string;
      role: string;
      token: string;
      created_at: string;
    }>(
      `SELECT ti.id, ti.team_id, t.name AS team_name, ti.role, ti.token, ti.created_at
       FROM team_invites ti
       JOIN teams t ON t.id = ti.team_id
       WHERE LOWER(ti.email) = LOWER($1)
         AND ti.status = 'pending'
       ORDER BY ti.created_at DESC`,
      [auth.user.email],
    );

    return NextResponse.json({
      planSummary: summary,
      teamWorkspaceAllowed: hasPlanFeature(summary.planTier, "team_workspace"),
      members,
      invites,
      incomingInvites: incomingInvitesRes.rows,
    });
  } catch (err) {
    console.error("[GET /api/team]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load team" },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    await ensureAppSchema();
    const summary = await getUserPlanAndCreditSummary(auth.user.id, null);

    if (!hasPlanFeature(summary.personalPlanTier, "team_workspace")) {
      return NextResponse.json(
        {
          error: "Team workspaces require Starter or Pro plan.",
        },
        { status: 403 },
      );
    }

    const body = (await request.json()) as unknown;
    const parsed = teamCreateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid team name", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const existing = await client.query<{ team_id: string }>(
        "SELECT team_id FROM team_members WHERE user_id = $1 LIMIT 1",
        [auth.user.id],
      );
      if (existing.rows[0]) {
        await client.query("ROLLBACK");
        return NextResponse.json(
          { error: "You already belong to a team workspace." },
          { status: 409 },
        );
      }

      const teamRes = await client.query<{
        id: string;
        name: string;
        owner_user_id: string;
      }>(
        `INSERT INTO teams (name, owner_user_id)
         VALUES ($1, $2)
         RETURNING id, name, owner_user_id`,
        [parsed.data.name, auth.user.id],
      );
      const team = teamRes.rows[0]!;

      await client.query(
        `INSERT INTO team_members (team_id, user_id, role)
         VALUES ($1, $2, 'owner')`,
        [team.id, auth.user.id],
      );

      await client.query("COMMIT");
      return NextResponse.json({ team }, { status: 201 });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error("[POST /api/team]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to create team" },
      { status: 500 },
    );
  }
}

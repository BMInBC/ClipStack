import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import { getUserPlanAndCreditSummary } from "@/lib/workspace";

export async function GET(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const summary = await getUserPlanAndCreditSummary(auth.user.id);

    const res = await pool.query(
      `SELECT DISTINCT p.id,
              p.user_id,
              p.team_id,
              p.title,
              p.lens,
              p.custom_prompt,
              p.status,
              p.duration_sec,
              p.width,
              p.height,
              p.error_message,
              p.analysis_credits_charged,
              p.created_at,
              COUNT(c.id)::int AS clip_count
       FROM projects p
       LEFT JOIN clips c ON c.project_id = p.id
       LEFT JOIN team_members tm ON tm.team_id = p.team_id AND tm.user_id = $1
       WHERE p.user_id = $1 OR tm.user_id IS NOT NULL
       GROUP BY p.id
       ORDER BY p.created_at DESC
       LIMIT 50`,
      [auth.user.id],
    );

    const projects = res.rows.map((row) => ({
      ...row,
      duration_sec: row.duration_sec !== null ? Number(row.duration_sec) : null,
      analysis_credits_charged: Number(row.analysis_credits_charged ?? 0),
    }));

    return NextResponse.json({
      projects,
      planSummary: summary,
    });
  } catch (err) {
    console.error("[GET /api/projects]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load projects" },
      { status: 500 },
    );
  }
}

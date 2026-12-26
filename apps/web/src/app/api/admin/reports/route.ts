import { NextResponse } from "next/server";
import {
  getCurrentPeriodKey,
  getImportConfig,
  isAdminEmail,
  PLAN_CONFIG,
  resolveEffectivePlanTier,
} from "@clipstack/shared";
import { requireAdminUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import { ensureAppSchema } from "@/lib/schema";

export async function GET(request: Request) {
  try {
    const auth = await requireAdminUser(request);
    if (auth.response) return auth.response;

    await ensureAppSchema();
    const periodKey = getCurrentPeriodKey();

    const [
      userCountsRes,
      usersRes,
      projectsCountRes,
      clipsStatsRes,
      exportsCountRes,
      openReportsCountRes,
      reportsRes,
      flaggedUsersRes,
      recentProjectsRes,
      unreadMessagesCountRes,
      founderMessagesRes,
    ] = await Promise.all([
      pool.query<{
        email: string;
        plan_tier: string;
        subscription_status: string;
        suspended_at: string | null;
      }>(
        "SELECT email, plan_tier, subscription_status, suspended_at FROM users",
      ),
      pool.query<{
        id: string;
        email: string;
        plan_tier: string;
        subscription_status: string;
        extra_seats: number;
        valid_infringement_count: number;
        repeat_infringer_flagged_at: string | null;
        suspended_at: string | null;
        suspension_reason: string | null;
        created_at: string;
        project_count: number;
        credits_used_this_month: number;
      }>(
        `SELECT u.id,
                u.email,
                u.plan_tier,
                u.subscription_status,
                u.extra_seats,
                u.valid_infringement_count,
                u.repeat_infringer_flagged_at,
                u.suspended_at,
                u.suspension_reason,
                u.created_at,
                COUNT(DISTINCT p.id)::int AS project_count,
                COALESCE(cl.used_credits, 0)::int AS credits_used_this_month
         FROM users u
         LEFT JOIN projects p ON p.user_id = u.id
         LEFT JOIN (
           SELECT user_id,
                  SUM(CASE WHEN amount < 0 OR reason = 'analysis_refund' THEN -amount ELSE 0 END) AS used_credits
           FROM credit_ledger
           WHERE period_key = $1
           GROUP BY user_id
         ) cl ON cl.user_id = u.id
         GROUP BY u.id, cl.used_credits
         ORDER BY u.created_at DESC
         LIMIT 250`,
        [periodKey],
      ),
      pool.query<{ total: number }>(
        "SELECT COUNT(*)::int AS total FROM projects",
      ),
      pool.query<{
        total_clips: number;
        completed_clips: number;
        remix_clips: number;
      }>(
        `SELECT COUNT(*)::int AS total_clips,
                COUNT(*) FILTER (WHERE status = 'completed')::int AS completed_clips,
                COUNT(*) FILTER (
                  WHERE jsonb_typeof(segments) = 'array' AND jsonb_array_length(segments) > 1
                )::int AS remix_clips
         FROM clips`,
      ),
      pool.query<{ total_exports: number; exports_last_7d: number }>(
        `SELECT COUNT(*)::int AS total_exports,
                COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days')::int AS exports_last_7d
         FROM export_events`,
      ),
      pool.query<{ total: number }>(
        "SELECT COUNT(*)::int AS total FROM content_reports WHERE status = 'open'",
      ),
      pool.query(
        `SELECT r.id,
                r.project_id,
                r.reported_user_id,
                r.reporter_name,
                r.reporter_email,
                r.content_reference,
                r.rights_claim,
                r.status,
                r.admin_notes,
                r.resolved_at,
                r.created_at,
                p.title AS project_title,
                p.source_type AS project_source_type,
                p.source_url AS project_source_url,
                u.email AS reported_user_email,
                u.valid_infringement_count,
                u.repeat_infringer_flagged_at,
                u.suspended_at
         FROM content_reports r
         LEFT JOIN projects p ON p.id = r.project_id
         LEFT JOIN users u ON u.id = r.reported_user_id
         ORDER BY (r.status = 'open') DESC, r.created_at DESC
         LIMIT 100`,
      ),
      pool.query(
        `SELECT id,
                email,
                plan_tier,
                valid_infringement_count,
                repeat_infringer_flagged_at,
                suspended_at,
                suspension_reason,
                created_at
         FROM users
         WHERE valid_infringement_count > 0
            OR repeat_infringer_flagged_at IS NOT NULL
            OR suspended_at IS NOT NULL
         ORDER BY valid_infringement_count DESC, created_at DESC
         LIMIT 100`,
      ),
      pool.query(
        `SELECT p.id,
                p.title,
                p.source_type,
                p.source_url,
                p.status,
                p.duration_sec,
                p.created_at,
                u.id AS owner_id,
                u.email AS owner_email,
                u.plan_tier AS owner_plan_tier,
                COUNT(c.id)::int AS clip_count
         FROM projects p
         JOIN users u ON u.id = p.user_id
         LEFT JOIN clips c ON c.project_id = p.id
         GROUP BY p.id, u.id
         ORDER BY p.created_at DESC
         LIMIT 100`,
      ),
      pool.query<{ total: number }>(
        "SELECT COUNT(*)::int AS total FROM founder_messages WHERE status = 'unread'",
      ),
      pool.query(
        `SELECT id,
                user_id,
                sender_name,
                sender_email,
                subject,
                message,
                source_page,
                status,
                admin_notes,
                created_at
         FROM founder_messages
         ORDER BY (status = 'unread') DESC, created_at DESC
         LIMIT 100`,
      ),
    ]);

    let freeUsers = 0;
    let starterUsers = 0;
    let proUsers = 0;
    let activeSubscriptions = 0;
    let suspendedUsers = 0;

    for (const row of userCountsRes.rows) {
      const effectiveTier = resolveEffectivePlanTier(row.plan_tier, row.email);
      if (effectiveTier === "pro") proUsers += 1;
      else if (effectiveTier === "starter") starterUsers += 1;
      else freeUsers += 1;

      if (row.subscription_status === "active") activeSubscriptions += 1;
      if (row.suspended_at) suspendedUsers += 1;
    }

    const users = usersRes.rows.map((u) => ({
      ...u,
      effective_plan_tier: resolveEffectivePlanTier(u.plan_tier, u.email),
      is_admin: isAdminEmail(u.email),
    }));

    const recentProjects = recentProjectsRes.rows.map((p) => ({
      ...p,
      duration_sec:
        p.duration_sec !== null && p.duration_sec !== undefined
          ? Number(p.duration_sec)
          : null,
      owner_effective_plan: resolveEffectivePlanTier(
        String(p.owner_plan_tier ?? "free"),
        String(p.owner_email ?? ""),
      ),
    }));

    const clipRow = clipsStatsRes.rows[0];
    const exportRow = exportsCountRes.rows[0];
    const totalClipsGenerated = clipRow?.total_clips ?? 0;
    const completedClips = clipRow?.completed_clips ?? 0;
    const remixClips = clipRow?.remix_clips ?? 0;
    const singleClips = Math.max(0, totalClipsGenerated - remixClips);
    const totalClipsExported = Math.max(
      exportRow?.total_exports ?? 0,
      completedClips,
    );
    const exportsLast7d = exportRow?.exports_last_7d ?? 0;

    const cfg = getImportConfig();
    return NextResponse.json({
      stats: {
        totalUsers: userCountsRes.rows.length,
        freeUsers,
        starterUsers,
        proUsers,
        activeSubscriptions,
        suspendedUsers,
        totalProjects: projectsCountRes.rows[0]?.total ?? 0,
        totalClipsGenerated,
        singleClips,
        remixClips,
        totalClipsExported,
        completedClips,
        exportsLast7d,
        openReports: openReportsCountRes.rows[0]?.total ?? 0,
        unreadMessages: unreadMessagesCountRes.rows[0]?.total ?? 0,
        freeRetentionDays: PLAN_CONFIG.free.mediaRetentionDays ?? 30,
      },
      users,
      reports: reportsRes.rows,
      flaggedUsers: flaggedUsersRes.rows,
      recentProjects,
      founderMessages: founderMessagesRes.rows,
      threshold: cfg.repeatInfringerThreshold,
      rightsReportEmail: cfg.rightsReportEmail,
    });
  } catch (err) {
    console.error("[GET /api/admin/reports]", err);
    return NextResponse.json(
      { error: "Failed to load admin console data" },
      { status: 500 },
    );
  }
}

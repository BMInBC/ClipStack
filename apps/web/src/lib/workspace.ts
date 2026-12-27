import { NextResponse } from "next/server";
import {
  getCurrentPeriodKey,
  getEffectiveMonthlyCredits,
  getEffectiveSeatCap,
  getPlanConfig,
  normalizePlanTier,
  type PlanDefinition,
  type PlanTier,
  resolveEffectivePlanTier,
  type TeamRole,
} from "@clipstack/shared";
import { pool } from "@/lib/db";
import { ensureAppSchema } from "@/lib/schema";

export interface TeamSummary {
  id: string;
  name: string;
  owner_user_id: string;
  role: TeamRole;
  monthly_credit_cap: number | null;
}

export interface PlanAndCreditSummary {
  userId: string;
  personalPlanTier: PlanTier;
  planTier: PlanTier;
  planConfig: PlanDefinition;
  extraSeats: number;
  seatCap: number;
  monthlyCreditsTotal: number;
  usedCreditsThisMonth: number;
  remainingCredits: number;
  periodKey: string;
  team: TeamSummary | null;
  billingOwnerId: string;
  memberRole: TeamRole;
  memberMonthlyCap: number | null;
  memberUsedThisMonth: number;
}

export async function getUserPlanAndCreditSummary(
  userId: string,
  requestedTeamId?: string | null,
): Promise<PlanAndCreditSummary> {
  await ensureAppSchema();
  const periodKey = getCurrentPeriodKey();

  const userRes = await pool.query<{
    id: string;
    email: string;
    plan_tier: string;
    extra_seats: number;
  }>("SELECT id, email, plan_tier, extra_seats FROM users WHERE id = $1", [userId]);

  const userRow = userRes.rows[0];
  if (!userRow) {
    throw new Error("User not found");
  }

  const personalPlanTier = resolveEffectivePlanTier(
    userRow.plan_tier,
    userRow.email,
  );
  let planTier = personalPlanTier;
  let extraSeats = Math.max(0, Number(userRow.extra_seats ?? 0));
  let billingOwnerId = userRow.id;
  let team: TeamSummary | null = null;
  let memberRole: TeamRole = "owner";
  let memberMonthlyCap: number | null = null;

  if (requestedTeamId !== null) {
    const teamRes = requestedTeamId
      ? await pool.query<{
          team_id: string;
          team_name: string;
          owner_user_id: string;
          role: TeamRole;
          monthly_credit_cap: number | null;
          owner_email: string;
          owner_plan_tier: string;
          owner_extra_seats: number;
        }>(
          `SELECT t.id AS team_id,
                  t.name AS team_name,
                  t.owner_user_id,
                  tm.role,
                  tm.monthly_credit_cap,
                  owner_u.email AS owner_email,
                  owner_u.plan_tier AS owner_plan_tier,
                  owner_u.extra_seats AS owner_extra_seats
           FROM team_members tm
           JOIN teams t ON t.id = tm.team_id
           JOIN users owner_u ON owner_u.id = t.owner_user_id
           WHERE tm.user_id = $1 AND t.id = $2
           LIMIT 1`,
          [userId, requestedTeamId],
        )
      : await pool.query<{
          team_id: string;
          team_name: string;
          owner_user_id: string;
          role: TeamRole;
          monthly_credit_cap: number | null;
          owner_email: string;
          owner_plan_tier: string;
          owner_extra_seats: number;
        }>(
          `SELECT t.id AS team_id,
                  t.name AS team_name,
                  t.owner_user_id,
                  tm.role,
                  tm.monthly_credit_cap,
                  owner_u.email AS owner_email,
                  owner_u.plan_tier AS owner_plan_tier,
                  owner_u.extra_seats AS owner_extra_seats
           FROM team_members tm
           JOIN teams t ON t.id = tm.team_id
           JOIN users owner_u ON owner_u.id = t.owner_user_id
           WHERE tm.user_id = $1
           ORDER BY (tm.role = 'owner') DESC, tm.created_at ASC
           LIMIT 1`,
          [userId],
        );

    const tRow = teamRes.rows[0];
    if (tRow) {
      team = {
        id: tRow.team_id,
        name: tRow.team_name,
        owner_user_id: tRow.owner_user_id,
        role: tRow.role,
        monthly_credit_cap: tRow.monthly_credit_cap,
      };
      planTier = resolveEffectivePlanTier(
        tRow.owner_plan_tier,
        tRow.owner_email,
      );
      extraSeats = Math.max(0, Number(tRow.owner_extra_seats ?? 0));
      billingOwnerId = tRow.owner_user_id;
      memberRole = tRow.role;
      memberMonthlyCap = tRow.monthly_credit_cap;
    } else if (requestedTeamId) {
      throw new Error("Team not found or access denied");
    }
  }

  let usedCreditsThisMonth = 0;
  let memberUsedThisMonth = 0;

  if (team) {
    const [poolUsageRes, memberUsageRes] = await Promise.all([
      pool.query<{ used: string }>(
        `SELECT GREATEST(0, COALESCE(SUM(CASE WHEN amount < 0 OR reason = 'analysis_refund' THEN -amount ELSE 0 END), 0))::text AS used
         FROM credit_ledger
         WHERE team_id = $1 AND period_key = $2`,
        [team.id, periodKey],
      ),
      pool.query<{ used: string }>(
        `SELECT GREATEST(0, COALESCE(SUM(CASE WHEN amount < 0 OR reason = 'analysis_refund' THEN -amount ELSE 0 END), 0))::text AS used
         FROM credit_ledger
         WHERE team_id = $1 AND user_id = $2 AND period_key = $3`,
        [team.id, userId, periodKey],
      ),
    ]);
    usedCreditsThisMonth = Number.parseInt(poolUsageRes.rows[0]?.used ?? "0", 10) || 0;
    memberUsedThisMonth = Number.parseInt(memberUsageRes.rows[0]?.used ?? "0", 10) || 0;
  } else {
    const usageRes = await pool.query<{ used: string }>(
      `SELECT GREATEST(0, COALESCE(SUM(CASE WHEN amount < 0 OR reason = 'analysis_refund' THEN -amount ELSE 0 END), 0))::text AS used
       FROM credit_ledger
       WHERE user_id = $1 AND team_id IS NULL AND period_key = $2`,
      [userId, periodKey],
    );
    usedCreditsThisMonth = Number.parseInt(usageRes.rows[0]?.used ?? "0", 10) || 0;
    memberUsedThisMonth = usedCreditsThisMonth;
  }

  const planConfig = getPlanConfig(planTier);
  const monthlyCreditsTotal = getEffectiveMonthlyCredits(planTier, extraSeats);
  const seatCap = getEffectiveSeatCap(planTier, extraSeats);
  const remainingCredits = Math.max(0, monthlyCreditsTotal - usedCreditsThisMonth);

  return {
    userId,
    personalPlanTier,
    planTier,
    planConfig,
    extraSeats,
    seatCap,
    monthlyCreditsTotal,
    usedCreditsThisMonth,
    remainingCredits,
    periodKey,
    team,
    billingOwnerId,
    memberRole,
    memberMonthlyCap,
    memberUsedThisMonth,
  };
}

export interface ProjectAccessContext {
  project: {
    id: string;
    user_id: string;
    team_id: string | null;
    title: string;
    lens: string;
    custom_prompt: string | null;
    status: string;
    source_r2_key: string | null;
    proxy_r2_key: string | null;
    audio_r2_key: string | null;
    duration_sec: string | null;
    fps: string | null;
    width: number | null;
    height: number | null;
    error_message: string | null;
    face_track: unknown;
    analysis_credits_charged: number;
    analysis_charged_at: string | null;
    edit_timeline: unknown;
    media_purged_at: string | null;
    progress_percent: number | null;
    progress_label: string | null;
    pipeline_run_id: string | null;
    stage_started_at: string | null;
    updated_at: string | null;
    created_at: string;
  };
  role: TeamRole;
  effectivePlanTier: PlanTier;
  extraSeats: number;
  billingOwnerId: string;
  teamId: string | null;
}

export interface ResolveProjectAccessOptions {
  includeFaceTrack?: boolean;
  includeEditTimeline?: boolean;
}

export async function resolveProjectAccess(
  userId: string,
  projectId: string,
  options?: ResolveProjectAccessOptions,
): Promise<ProjectAccessContext | null> {
  await ensureAppSchema();

  const includeFaceTrack = options?.includeFaceTrack === true;
  const includeEditTimeline = options?.includeEditTimeline === true;

  const res = await pool.query<{
    id: string;
    user_id: string;
    team_id: string | null;
    title: string;
    lens: string;
    custom_prompt: string | null;
    status: string;
    source_r2_key: string | null;
    proxy_r2_key: string | null;
    audio_r2_key: string | null;
    duration_sec: string | null;
    fps: string | null;
    width: number | null;
    height: number | null;
    error_message: string | null;
    face_track: unknown;
    analysis_credits_charged: number;
    analysis_charged_at: string | null;
    edit_timeline: unknown;
    media_purged_at: string | null;
    progress_percent: number | null;
    progress_label: string | null;
    pipeline_run_id: string | null;
    stage_started_at: string | null;
    updated_at: string | null;
    created_at: string;
    member_role: TeamRole | null;
    billing_plan_tier: string;
    billing_extra_seats: number;
    billing_owner_id: string;
    billing_owner_email: string;
    actor_email: string;
  }>(
    `SELECT p.id,
            p.user_id,
            p.team_id,
            p.title,
            p.lens,
            p.custom_prompt,
            p.status,
            p.source_r2_key,
            p.proxy_r2_key,
            p.audio_r2_key,
            p.duration_sec,
            p.fps,
            p.width,
            p.height,
            p.error_message,
            ${includeFaceTrack ? "p.face_track" : "NULL::jsonb AS face_track"},
            p.analysis_credits_charged,
            p.analysis_charged_at,
            ${includeEditTimeline ? "p.edit_timeline" : "NULL::jsonb AS edit_timeline"},
            p.media_purged_at,
            p.progress_percent,
            p.progress_label,
            p.pipeline_run_id,
            p.stage_started_at,
            p.updated_at,
            p.created_at,
            tm.role AS member_role,
            COALESCE(t_owner.plan_tier, p_owner.plan_tier) AS billing_plan_tier,
            COALESCE(t_owner.extra_seats, p_owner.extra_seats) AS billing_extra_seats,
            COALESCE(t_owner.id, p_owner.id) AS billing_owner_id,
            COALESCE(t_owner.email, p_owner.email) AS billing_owner_email,
            actor_u.email AS actor_email
     FROM projects p
     JOIN users p_owner ON p_owner.id = p.user_id
     JOIN users actor_u ON actor_u.id = $2
     LEFT JOIN teams t ON t.id = p.team_id
     LEFT JOIN users t_owner ON t_owner.id = t.owner_user_id
     LEFT JOIN team_members tm ON tm.team_id = p.team_id AND tm.user_id = $2
     WHERE p.id = $1
       AND (p.user_id = $2 OR tm.user_id IS NOT NULL)
     LIMIT 1`,
    [projectId, userId],
  );

  const row = res.rows[0];
  if (!row) return null;

  const role: TeamRole =
    row.user_id === userId && !row.team_id
      ? "owner"
      : row.member_role ?? (row.user_id === userId ? "owner" : "viewer");

  const effectivePlanTier =
    resolveEffectivePlanTier(null, row.actor_email) === "pro"
      ? "pro"
      : resolveEffectivePlanTier(row.billing_plan_tier, row.billing_owner_email);

  return {
    project: {
      id: row.id,
      user_id: row.user_id,
      team_id: row.team_id,
      title: row.title,
      lens: row.lens,
      custom_prompt: row.custom_prompt,
      status: row.status,
      source_r2_key: row.source_r2_key,
      proxy_r2_key: row.proxy_r2_key,
      audio_r2_key: row.audio_r2_key,
      duration_sec: row.duration_sec,
      fps: row.fps,
      width: row.width,
      height: row.height,
      error_message: row.error_message,
      face_track: row.face_track,
      analysis_credits_charged: Number(row.analysis_credits_charged ?? 0),
      analysis_charged_at: row.analysis_charged_at,
      edit_timeline: row.edit_timeline,
      media_purged_at: row.media_purged_at,
      progress_percent:
        typeof row.progress_percent === "number" ? row.progress_percent : null,
      progress_label: row.progress_label ?? null,
      pipeline_run_id: row.pipeline_run_id ?? null,
      stage_started_at: row.stage_started_at ?? null,
      updated_at: row.updated_at ?? null,
      created_at: row.created_at,
    },
    role,
    effectivePlanTier,
    extraSeats: Math.max(0, Number(row.billing_extra_seats ?? 0)),
    billingOwnerId: row.billing_owner_id,
    teamId: row.team_id,
  };
}

export function requireProjectRole(
  role: TeamRole,
  allowedRoles: TeamRole[],
): NextResponse | null {
  if (!allowedRoles.includes(role)) {
    return NextResponse.json(
      {
        error: `This action requires ${allowedRoles.join(" or ")} permission in this workspace (your role: ${role}).`,
      },
      { status: 403 },
    );
  }
  return null;
}

export async function getUserDailyExportCounts(
  userId: string,
): Promise<{ totalToday: number; count4kToday: number }> {
  await ensureAppSchema();
  const res = await pool.query<{ total_today: string; count_4k_today: string }>(
    `SELECT COUNT(*)::text AS total_today,
            COUNT(*) FILTER (WHERE resolution = '4k')::text AS count_4k_today
     FROM export_events
     WHERE user_id = $1
       AND created_at >= NOW() - INTERVAL '24 hours'`,
    [userId],
  );
  return {
    totalToday: Number.parseInt(res.rows[0]?.total_today ?? "0", 10) || 0,
    count4kToday: Number.parseInt(res.rows[0]?.count_4k_today ?? "0", 10) || 0,
  };
}

import {
  calculateVideoCredits,
  evaluateCreditCheck,
  getCurrentPeriodKey,
  resolveEffectivePlanTier,
} from "@clipstack/shared";
import { ensureWorkerSchema, pool } from "./db.js";

export class InsufficientCreditsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InsufficientCreditsError";
  }
}

interface ProjectCreditContextRow {
  project_id: string;
  user_id: string;
  team_id: string | null;
  duration_sec: string | null;
  analysis_credits_charged: number;
  analysis_charged_at: string | null;
  billing_plan_tier: string;
  billing_extra_seats: number;
  billing_owner_email: string;
  member_monthly_cap: number | null;
}

async function loadProjectCreditContext(
  projectId: string,
): Promise<ProjectCreditContextRow> {
  await ensureWorkerSchema();

  const res = await pool.query<ProjectCreditContextRow>(
    `SELECT p.id AS project_id,
            p.user_id,
            p.team_id,
            p.duration_sec,
            p.analysis_credits_charged,
            p.analysis_charged_at,
            COALESCE(t_owner.plan_tier, p_owner.plan_tier) AS billing_plan_tier,
            COALESCE(t_owner.extra_seats, p_owner.extra_seats) AS billing_extra_seats,
            COALESCE(t_owner.email, p_owner.email) AS billing_owner_email,
            tm.monthly_credit_cap AS member_monthly_cap
     FROM projects p
     JOIN users p_owner ON p_owner.id = p.user_id
     LEFT JOIN teams t ON t.id = p.team_id
     LEFT JOIN users t_owner ON t_owner.id = t.owner_user_id
     LEFT JOIN team_members tm ON tm.team_id = p.team_id AND tm.user_id = p.user_id
     WHERE p.id = $1
     LIMIT 1`,
    [projectId],
  );

  const row = res.rows[0];
  if (!row) {
    throw new Error(`Project not found: ${projectId}`);
  }
  return row;
}

async function queryPeriodUsage(
  ctx: ProjectCreditContextRow,
  periodKey: string,
): Promise<{ poolUsed: number; memberUsed: number }> {
  if (ctx.team_id) {
    const [poolRes, memberRes] = await Promise.all([
      pool.query<{ used: string }>(
        `SELECT COALESCE(SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END), 0)::text AS used
         FROM credit_ledger
         WHERE team_id = $1 AND period_key = $2`,
        [ctx.team_id, periodKey],
      ),
      pool.query<{ used: string }>(
        `SELECT COALESCE(SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END), 0)::text AS used
         FROM credit_ledger
         WHERE team_id = $1 AND user_id = $2 AND period_key = $3`,
        [ctx.team_id, ctx.user_id, periodKey],
      ),
    ]);
    return {
      poolUsed: Number.parseInt(poolRes.rows[0]?.used ?? "0", 10) || 0,
      memberUsed: Number.parseInt(memberRes.rows[0]?.used ?? "0", 10) || 0,
    };
  }

  const res = await pool.query<{ used: string }>(
    `SELECT COALESCE(SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END), 0)::text AS used
     FROM credit_ledger
     WHERE user_id = $1 AND team_id IS NULL AND period_key = $2`,
    [ctx.user_id, periodKey],
  );
  const used = Number.parseInt(res.rows[0]?.used ?? "0", 10) || 0;
  return { poolUsed: used, memberUsed: used };
}

/**
 * Checks whether the workspace/user has enough credits for a project before
 * expensive Whisper/LLM analysis starts. Does not mutate ledger.
 */
export async function checkProjectCreditBalanceBeforeAnalysis(
  projectId: string,
  durationSecOverride?: number,
): Promise<{ requiredCredits: number; alreadyCharged: boolean }> {
  const ctx = await loadProjectCreditContext(projectId);
  if (ctx.analysis_charged_at) {
    return { requiredCredits: 0, alreadyCharged: true };
  }

  const durationSec =
    durationSecOverride ??
    (Number.parseFloat(ctx.duration_sec ?? "0") || 60);
  const requiredCredits = calculateVideoCredits(durationSec);
  const periodKey = getCurrentPeriodKey();
  const usage = await queryPeriodUsage(ctx, periodKey);

  const check = evaluateCreditCheck({
    planTier: resolveEffectivePlanTier(
      ctx.billing_plan_tier,
      ctx.billing_owner_email,
    ),
    extraSeats: ctx.billing_extra_seats,
    usedCreditsInPeriod: usage.poolUsed,
    requiredCredits,
    alreadyCharged: false,
    memberMonthlyCap: ctx.member_monthly_cap,
    memberUsedInPeriod: usage.memberUsed,
  });

  if (!check.allowed) {
    throw new InsufficientCreditsError(
      check.reason || "Insufficient credits to analyze this video.",
    );
  }

  return { requiredCredits, alreadyCharged: false };
}

/**
 * Atomically checks balance and charges credits once per project before AI analysis.
 * Subsequent re-runs, re-edits, or re-exports charge 0 credits.
 */
export async function checkAndChargeProjectAnalysisCredits(
  projectId: string,
  durationSecOverride?: number,
): Promise<{ charged: number; alreadyCharged: boolean }> {
  await ensureWorkerSchema();
  const periodKey = getCurrentPeriodKey();
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const projRes = await client.query<{
      id: string;
      user_id: string;
      team_id: string | null;
      duration_sec: string | null;
      analysis_charged_at: string | null;
    }>(
      `SELECT id, user_id, team_id, duration_sec, analysis_charged_at
       FROM projects
       WHERE id = $1
       FOR UPDATE`,
      [projectId],
    );

    const proj = projRes.rows[0];
    if (!proj) {
      throw new Error(`Project not found: ${projectId}`);
    }

    if (proj.analysis_charged_at) {
      await client.query("COMMIT");
      return { charged: 0, alreadyCharged: true };
    }

    const durationSec =
      durationSecOverride ??
      (Number.parseFloat(proj.duration_sec ?? "0") || 60);
    const requiredCredits = calculateVideoCredits(durationSec);

    const billingRes = await client.query<{
      billing_plan_tier: string;
      billing_extra_seats: number;
      billing_owner_email: string;
      member_monthly_cap: number | null;
    }>(
      `SELECT COALESCE(t_owner.plan_tier, p_owner.plan_tier) AS billing_plan_tier,
              COALESCE(t_owner.extra_seats, p_owner.extra_seats) AS billing_extra_seats,
              COALESCE(t_owner.email, p_owner.email) AS billing_owner_email,
              tm.monthly_credit_cap AS member_monthly_cap
       FROM users p_owner
       LEFT JOIN teams t ON t.id = $2
       LEFT JOIN users t_owner ON t_owner.id = t.owner_user_id
       LEFT JOIN team_members tm ON tm.team_id = $2 AND tm.user_id = $1
       WHERE p_owner.id = $1
       LIMIT 1`,
      [proj.user_id, proj.team_id],
    );

    const bRow = billingRes.rows[0];
    if (!bRow) {
      throw new Error(`Billing owner not found for project ${projectId}`);
    }

    let poolUsed = 0;
    let memberUsed = 0;
    if (proj.team_id) {
      const [pUsage, mUsage] = await Promise.all([
        client.query<{ used: string }>(
          `SELECT COALESCE(SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END), 0)::text AS used
           FROM credit_ledger
           WHERE team_id = $1 AND period_key = $2`,
          [proj.team_id, periodKey],
        ),
        client.query<{ used: string }>(
          `SELECT COALESCE(SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END), 0)::text AS used
           FROM credit_ledger
           WHERE team_id = $1 AND user_id = $2 AND period_key = $3`,
          [proj.team_id, proj.user_id, periodKey],
        ),
      ]);
      poolUsed = Number.parseInt(pUsage.rows[0]?.used ?? "0", 10) || 0;
      memberUsed = Number.parseInt(mUsage.rows[0]?.used ?? "0", 10) || 0;
    } else {
      const uRes = await client.query<{ used: string }>(
        `SELECT COALESCE(SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END), 0)::text AS used
         FROM credit_ledger
         WHERE user_id = $1 AND team_id IS NULL AND period_key = $2`,
        [proj.user_id, periodKey],
      );
      poolUsed = Number.parseInt(uRes.rows[0]?.used ?? "0", 10) || 0;
      memberUsed = poolUsed;
    }

    const check = evaluateCreditCheck({
      planTier: resolveEffectivePlanTier(
        bRow.billing_plan_tier,
        bRow.billing_owner_email,
      ),
      extraSeats: bRow.billing_extra_seats,
      usedCreditsInPeriod: poolUsed,
      requiredCredits,
      alreadyCharged: false,
      memberMonthlyCap: bRow.member_monthly_cap,
      memberUsedInPeriod: memberUsed,
    });

    if (!check.allowed) {
      await client.query("ROLLBACK");
      throw new InsufficientCreditsError(
        check.reason || "Insufficient credits to analyze this video.",
      );
    }

    await client.query(
      `UPDATE projects
       SET analysis_credits_charged = $1,
           analysis_charged_at = NOW()
       WHERE id = $2`,
      [check.chargeAmount, projectId],
    );

    await client.query(
      `INSERT INTO credit_ledger (user_id, team_id, project_id, amount, reason, period_key)
       VALUES ($1, $2, $3, $4, 'project_analysis', $5)`,
      [proj.user_id, proj.team_id, projectId, -check.chargeAmount, periodKey],
    );

    const usedSeconds = Math.max(1, Math.round(durationSec));
    await client.query(
      "UPDATE users SET monthly_sec_used = monthly_sec_used + $1 WHERE id = $2",
      [usedSeconds, proj.user_id],
    );

    await client.query("COMMIT");
    return { charged: check.chargeAmount, alreadyCharged: false };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

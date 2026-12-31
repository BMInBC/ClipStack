import {
  calculateVideoCredits,
  evaluateCreditCheck,
  getCurrentPeriodKey,
  resolveCreditPeriodKey,
  resolveUserSubscriptionEntitlement,
  type SubscriptionEntitlementResult,
} from "@clipstack/shared";
import {
  COLLECTIONS,
  creditCounterKey,
  newId,
  nowIso,
} from "@clipstack/shared/firestore";
import { db } from "./db.js";

export class InsufficientCreditsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InsufficientCreditsError";
  }
}

export class MissingDurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MissingDurationError";
  }
}

export function requirePositiveDurationSec(
  raw: number | string | null | undefined,
  context: string,
): number {
  const parsed = typeof raw === "number" ? raw : Number.parseFloat(raw ?? "");
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new MissingDurationError(
      `Missing or invalid video duration for ${context}. Probe the media file before billing or analysis.`,
    );
  }
  return parsed;
}

function netLedgerDelta(row: { amount?: unknown; reason?: unknown }): number {
  const amount = Number(row.amount ?? 0);
  if (!Number.isFinite(amount)) return 0;
  if (amount < 0 || row.reason === "analysis_refund") {
    return -amount;
  }
  return 0;
}

interface BillingContext {
  projectId: string;
  userId: string;
  teamId: string | null;
  durationSec: number | null;
  analysisCreditsCharged: number;
  analysisChargedAt: string | null;
  billingOwnerId: string;
  billingExtraSeats: number;
  billingEntitlement: SubscriptionEntitlementResult;
  billingPeriodKey: string;
  memberMonthlyCap: number | null;
}

async function loadProjectCreditContext(
  projectId: string,
  tx?: FirebaseFirestore.Transaction,
): Promise<BillingContext> {
  const projRef = db.collection(COLLECTIONS.projects).doc(projectId);
  const projSnap = tx ? await tx.get(projRef) : await projRef.get();
  if (!projSnap.exists) {
    throw new Error(`Project not found: ${projectId}`);
  }
  const proj = projSnap.data() as Record<string, unknown>;
  const userId = String(proj.user_id ?? "");
  const teamId = typeof proj.team_id === "string" && proj.team_id ? proj.team_id : null;

  const pOwnerRef = db.collection(COLLECTIONS.users).doc(userId);
  const pOwnerSnap = tx ? await tx.get(pOwnerRef) : await pOwnerRef.get();
  const pOwner = (pOwnerSnap.data() ?? {}) as Record<string, unknown>;

  let billingOwner = pOwner;
  let billingOwnerId = userId;
  let memberMonthlyCap: number | null = null;

  if (teamId) {
    const teamRef = db.collection(COLLECTIONS.teams).doc(teamId);
    const teamSnap = tx ? await tx.get(teamRef) : await teamRef.get();
    const team = teamSnap.data() as Record<string, unknown> | undefined;
    if (team && typeof team.owner_user_id === "string" && team.owner_user_id) {
      const tOwnerRef = db.collection(COLLECTIONS.users).doc(team.owner_user_id);
      const tOwnerSnap = tx ? await tx.get(tOwnerRef) : await tOwnerRef.get();
      if (tOwnerSnap.exists) {
        billingOwner = (tOwnerSnap.data() ?? {}) as Record<string, unknown>;
        billingOwnerId = team.owner_user_id;
      }
    }

    const memberQuery = db
      .collection(COLLECTIONS.teamMembers)
      .where("team_id", "==", teamId)
      .where("user_id", "==", userId)
      .limit(1);
    const memberSnap = tx ? await tx.get(memberQuery) : await memberQuery.get();
    if (memberSnap.empty && userId !== billingOwnerId) {
      throw new InsufficientCreditsError(
        "You no longer have access to this team workspace.",
      );
    }
    const memberData = memberSnap.docs[0]?.data() as Record<string, unknown> | undefined;
    if (
      memberData &&
      memberData.monthly_credit_cap !== null &&
      memberData.monthly_credit_cap !== undefined
    ) {
      const parsed = Number(memberData.monthly_credit_cap);
      memberMonthlyCap = Number.isFinite(parsed) ? parsed : null;
    }
  }

  const rawDur = proj.duration_sec;
  const durationSec =
    rawDur !== null && rawDur !== undefined && Number.isFinite(Number(rawDur))
      ? Number(rawDur)
      : null;

  return {
    projectId,
    userId,
    teamId,
    durationSec,
    analysisCreditsCharged: Number(proj.analysis_credits_charged ?? 0) || 0,
    analysisChargedAt:
      typeof proj.analysis_charged_at === "string" ? proj.analysis_charged_at : null,
    billingOwnerId,
    billingExtraSeats: Number(billingOwner.extra_seats ?? 0) || 0,
    billingEntitlement: resolveUserSubscriptionEntitlement(billingOwner),
    billingPeriodKey: resolveCreditPeriodKey(billingOwner),
    memberMonthlyCap,
  };
}

async function readCounterOrFallback(
  key: string,
  fallbackQuery: () => FirebaseFirestore.Query,
  tx?: FirebaseFirestore.Transaction,
): Promise<{ used: number; ref: FirebaseFirestore.DocumentReference }> {
  const ref = db.collection(COLLECTIONS.creditUsageCounters).doc(key);
  const snap = tx ? await tx.get(ref) : await ref.get();
  if (snap.exists) {
    const val = Number((snap.data() as Record<string, unknown>)?.used ?? 0);
    return { used: Number.isFinite(val) ? Math.max(0, val) : 0, ref };
  }
  const q = fallbackQuery();
  const ledgerSnap = tx ? await tx.get(q) : await q.get();
  let sum = 0;
  for (const doc of ledgerSnap.docs) {
    sum += netLedgerDelta(doc.data() as Record<string, unknown>);
  }
  return { used: Math.max(0, sum), ref };
}

async function readOwnerPoolCounterOrFallback(
  billingOwnerId: string,
  teamId: string | null,
  periodKey: string,
  tx?: FirebaseFirestore.Transaction,
): Promise<{ used: number; ref: FirebaseFirestore.DocumentReference }> {
  const ownerKey = creditCounterKey({
    kind: "owner",
    ownerUserId: billingOwnerId,
    periodKey,
  });
  const ref = db.collection(COLLECTIONS.creditUsageCounters).doc(ownerKey);
  const snap = tx ? await tx.get(ref) : await ref.get();
  if (snap.exists) {
    const val = Number((snap.data() as Record<string, unknown>)?.used ?? 0);
    return { used: Number.isFinite(val) ? Math.max(0, val) : 0, ref };
  }

  // Fallback for pre-migration counters: combine legacy personal counter + team counter
  const legacyUserRef = db
    .collection(COLLECTIONS.creditUsageCounters)
    .doc(creditCounterKey({ kind: "user", userId: billingOwnerId, periodKey }));
  const legacyTeamRef = teamId
    ? db
        .collection(COLLECTIONS.creditUsageCounters)
        .doc(creditCounterKey({ kind: "team", teamId, periodKey }))
    : null;
  const [legacyUserSnap, legacyTeamSnap] = await Promise.all([
    tx ? tx.get(legacyUserRef) : legacyUserRef.get(),
    legacyTeamRef ? (tx ? tx.get(legacyTeamRef) : legacyTeamRef.get()) : Promise.resolve(null),
  ]);

  if (legacyUserSnap.exists || legacyTeamSnap?.exists) {
    const uVal = legacyUserSnap.exists
      ? Math.max(0, Number(legacyUserSnap.data()?.used ?? 0) || 0)
      : 0;
    const tVal = legacyTeamSnap?.exists
      ? Math.max(0, Number(legacyTeamSnap.data()?.used ?? 0) || 0)
      : 0;
    return { used: uVal + tVal, ref };
  }

  // Final fallback: sum credit_ledger entries for this billing owner + period
  const ownerLedgerQuery = db
    .collection(COLLECTIONS.creditLedger)
    .where("billing_owner_id", "==", billingOwnerId)
    .where("period_key", "==", periodKey);
  const ownerLedgerSnap = tx ? await tx.get(ownerLedgerQuery) : await ownerLedgerQuery.get();
  let sum = 0;
  for (const doc of ownerLedgerSnap.docs) {
    sum += netLedgerDelta(doc.data() as Record<string, unknown>);
  }
  return { used: Math.max(0, sum), ref };
}

async function queryPeriodUsage(
  ctx: BillingContext,
  periodKey: string,
  tx?: FirebaseFirestore.Transaction,
): Promise<{
  poolUsed: number;
  memberUsed: number;
  poolRef: FirebaseFirestore.DocumentReference;
  memberRef: FirebaseFirestore.DocumentReference | null;
}> {
  if (ctx.teamId) {
    const memberKey = creditCounterKey({
      kind: "team_member",
      teamId: ctx.teamId,
      userId: ctx.userId,
      periodKey,
    });
    const [poolCounter, memberCounter] = await Promise.all([
      readOwnerPoolCounterOrFallback(ctx.billingOwnerId, ctx.teamId, periodKey, tx),
      readCounterOrFallback(
        memberKey,
        () =>
          db
            .collection(COLLECTIONS.creditLedger)
            .where("team_id", "==", ctx.teamId)
            .where("user_id", "==", ctx.userId)
            .where("period_key", "==", periodKey),
        tx,
      ),
    ]);
    return {
      poolUsed: poolCounter.used,
      memberUsed: memberCounter.used,
      poolRef: poolCounter.ref,
      memberRef: memberCounter.ref,
    };
  }

  const counter = await readOwnerPoolCounterOrFallback(
    ctx.billingOwnerId,
    null,
    periodKey,
    tx,
  );
  return {
    poolUsed: counter.used,
    memberUsed: counter.used,
    poolRef: counter.ref,
    memberRef: null,
  };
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
  if (ctx.analysisChargedAt) {
    return { requiredCredits: 0, alreadyCharged: true };
  }

  const durationSec = requirePositiveDurationSec(
    durationSecOverride ?? ctx.durationSec,
    `project ${projectId}`,
  );
  const requiredCredits = calculateVideoCredits(durationSec);
  const periodKey = ctx.billingPeriodKey;
  const usage = await queryPeriodUsage(ctx, periodKey);

  const check = evaluateCreditCheck({
    planTier: ctx.billingEntitlement.effectivePlanTier,
    extraSeats: ctx.billingExtraSeats,
    usedCreditsInPeriod: usage.poolUsed,
    requiredCredits,
    alreadyCharged: false,
    memberMonthlyCap: ctx.memberMonthlyCap,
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
 * Uses Firestore transaction + per-period counter docs to prevent concurrent overspend.
 */
export async function checkAndChargeProjectAnalysisCredits(
  projectId: string,
  durationSecOverride?: number,
): Promise<{ charged: number; alreadyCharged: boolean }> {
  return db.runTransaction(async (tx) => {
    const ctx = await loadProjectCreditContext(projectId, tx);
    if (ctx.analysisChargedAt) {
      return { charged: 0, alreadyCharged: true };
    }

    const periodKey = ctx.billingPeriodKey;
    const durationSec = requirePositiveDurationSec(
      durationSecOverride ?? ctx.durationSec,
      `project ${projectId}`,
    );
    const requiredCredits = calculateVideoCredits(durationSec);
    const usage = await queryPeriodUsage(ctx, periodKey, tx);

    const check = evaluateCreditCheck({
      planTier: ctx.billingEntitlement.effectivePlanTier,
      extraSeats: ctx.billingExtraSeats,
      usedCreditsInPeriod: usage.poolUsed,
      requiredCredits,
      alreadyCharged: false,
      memberMonthlyCap: ctx.memberMonthlyCap,
      memberUsedInPeriod: usage.memberUsed,
    });

    if (!check.allowed) {
      throw new InsufficientCreditsError(
        check.reason || "Insufficient credits to analyze this video.",
      );
    }

    const ts = nowIso();
    const userRef = db.collection(COLLECTIONS.users).doc(ctx.userId);
    const userSnap = await tx.get(userRef);
    const prevSecUsed = Number(userSnap.data()?.monthly_sec_used ?? 0) || 0;
    const usedSeconds = Math.max(1, Math.round(durationSec));

    let downgradeOwnerRef: FirebaseFirestore.DocumentReference | null = null;
    let downgradePatch: Record<string, unknown> | null = null;
    if (ctx.billingEntitlement.needsDowngrade && ctx.billingOwnerId) {
      const bOwnerRef = db.collection(COLLECTIONS.users).doc(ctx.billingOwnerId);
      const bOwnerSnap =
        ctx.billingOwnerId === ctx.userId ? userSnap : await tx.get(bOwnerRef);
      if (bOwnerSnap.exists) {
        const fresh = (bOwnerSnap.data() ?? {}) as Record<string, unknown>;
        const recheck = resolveUserSubscriptionEntitlement(fresh);
        if (recheck.needsDowngrade) {
          const nextStatus =
            recheck.downgradeReason === "cancelled"
              ? "cancelled"
              : recheck.downgradeReason === "past_due_expired"
                ? "past_due"
                : "expired";
          downgradeOwnerRef = bOwnerRef;
          downgradePatch = {
            plan_tier: "free",
            subscription_status: nextStatus,
            had_paid_plan: true,
            ...(fresh.downgraded_from_paid_at ? {} : { downgraded_from_paid_at: ts }),
          };
        }
      }
    }

    if (downgradeOwnerRef && downgradePatch) {
      tx.update(downgradeOwnerRef, downgradePatch);
    }

    tx.update(db.collection(COLLECTIONS.projects).doc(projectId), {
      analysis_credits_charged: check.chargeAmount,
      analysis_charged_at: ts,
      analysis_billing_owner_id: ctx.billingOwnerId,
      analysis_period_key: periodKey,
      updated_at: ts,
    });

    const ledgerId = newId();
    tx.set(db.collection(COLLECTIONS.creditLedger).doc(ledgerId), {
      id: ledgerId,
      user_id: ctx.userId,
      billing_owner_id: ctx.billingOwnerId,
      team_id: ctx.teamId,
      project_id: projectId,
      amount: -check.chargeAmount,
      reason: "project_analysis",
      period_key: periodKey,
      created_at: ts,
    });

    tx.set(
      usage.poolRef,
      {
        used: usage.poolUsed + check.chargeAmount,
        period_key: periodKey,
        updated_at: ts,
      },
      { merge: true },
    );
    if (usage.memberRef) {
      tx.set(
        usage.memberRef,
        {
          used: usage.memberUsed + check.chargeAmount,
          period_key: periodKey,
          updated_at: ts,
        },
        { merge: true },
      );
    }

    tx.update(userRef, {
      monthly_sec_used: prevSecUsed + usedSeconds,
    });

    return { charged: check.chargeAmount, alreadyCharged: false };
  });
}

export interface RefundResult {
  refunded: number;
  alreadyRefunded: boolean;
  reason?: "not_found" | "not_charged" | "has_clips";
}

/**
 * Idempotently refunds an analysis charge for a project that ended with no clips
 * after a final failure. Runs inside a single Firestore transaction.
 */
export async function refundProjectAnalysisCredits(
  projectId: string,
  options?: { currentPeriodKey?: string },
): Promise<RefundResult> {
  const currentPeriodKey = options?.currentPeriodKey ?? getCurrentPeriodKey();

  return db.runTransaction(async (tx) => {
    const projRef = db.collection(COLLECTIONS.projects).doc(projectId);
    const projSnap = await tx.get(projRef);
    if (!projSnap.exists) {
      return { refunded: 0, alreadyRefunded: false, reason: "not_found" };
    }
    const proj = projSnap.data() as Record<string, unknown>;
    const chargedAmount = Number(proj.analysis_credits_charged ?? 0) || 0;
    if (!proj.analysis_charged_at || chargedAmount <= 0) {
      return { refunded: 0, alreadyRefunded: true, reason: "not_charged" };
    }

    const clipSnap = await tx.get(
      db
        .collection(COLLECTIONS.clips)
        .where("project_id", "==", projectId)
        .limit(1),
    );
    if (!clipSnap.empty) {
      return { refunded: 0, alreadyRefunded: false, reason: "has_clips" };
    }

    const chargeSnap = await tx.get(
      db
        .collection(COLLECTIONS.creditLedger)
        .where("project_id", "==", projectId)
        .where("reason", "==", "project_analysis"),
    );
    const chargeDocs = chargeSnap.docs
      .map((d) => d.data() as Record<string, unknown>)
      .filter((d) => Number(d.amount ?? 0) < 0)
      .sort((a, b) =>
        String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")),
      );
    const chargeRow = chargeDocs[0];

    const refundUserId = String(chargeRow?.user_id ?? proj.user_id ?? "");
    const refundTeamId = chargeRow
      ? (typeof chargeRow.team_id === "string" && chargeRow.team_id
          ? chargeRow.team_id
          : null)
      : (typeof proj.team_id === "string" && proj.team_id ? proj.team_id : null);

    let refundBillingOwnerId =
      (typeof proj.analysis_billing_owner_id === "string" &&
      proj.analysis_billing_owner_id
        ? proj.analysis_billing_owner_id
        : null) ||
      (typeof chargeRow?.billing_owner_id === "string" &&
      chargeRow.billing_owner_id
        ? (chargeRow.billing_owner_id as string)
        : null);
    if (!refundBillingOwnerId && refundTeamId) {
      const teamSnap = await tx.get(
        db.collection(COLLECTIONS.teams).doc(refundTeamId),
      );
      const tOwner = teamSnap.data()?.owner_user_id;
      if (typeof tOwner === "string" && tOwner) {
        refundBillingOwnerId = tOwner;
      }
    }
    if (!refundBillingOwnerId) {
      refundBillingOwnerId = refundUserId;
    }

    const refundPeriodKey = String(
      (typeof proj.analysis_period_key === "string" && proj.analysis_period_key
        ? proj.analysis_period_key
        : null) ??
        chargeRow?.period_key ??
        currentPeriodKey,
    );
    const refundAmount = chargeRow
      ? Math.max(0, Math.abs(Number(chargeRow.amount ?? 0)))
      : Math.max(0, chargedAmount);

    const ctxForUsage: BillingContext = {
      projectId,
      userId: refundUserId,
      teamId: refundTeamId,
      durationSec: null,
      analysisCreditsCharged: chargedAmount,
      analysisChargedAt: String(proj.analysis_charged_at),
      billingOwnerId: refundBillingOwnerId,
      billingExtraSeats: 0,
      billingEntitlement: resolveUserSubscriptionEntitlement({ plan_tier: "free" }),
      billingPeriodKey: refundPeriodKey,
      memberMonthlyCap: null,
    };
    const usage = await queryPeriodUsage(ctxForUsage, refundPeriodKey, tx);

    let userRef: FirebaseFirestore.DocumentReference | null = null;
    let prevSecUsed = 0;
    const durationSec = Number.parseFloat(String(proj.duration_sec ?? "0"));
    if (
      refundPeriodKey === currentPeriodKey &&
      Number.isFinite(durationSec) &&
      durationSec > 0 &&
      refundUserId
    ) {
      userRef = db.collection(COLLECTIONS.users).doc(refundUserId);
      const userSnap = await tx.get(userRef);
      prevSecUsed = Number(userSnap.data()?.monthly_sec_used ?? 0) || 0;
    }

    const ts = nowIso();
    if (refundAmount > 0) {
      const ledgerId = newId();
      tx.set(db.collection(COLLECTIONS.creditLedger).doc(ledgerId), {
        id: ledgerId,
        user_id: refundUserId,
        billing_owner_id: refundBillingOwnerId,
        team_id: refundTeamId,
        project_id: projectId,
        amount: refundAmount,
        reason: "analysis_refund",
        period_key: refundPeriodKey,
        created_at: ts,
      });

      tx.set(
        usage.poolRef,
        {
          used: Math.max(0, usage.poolUsed - refundAmount),
          period_key: refundPeriodKey,
          updated_at: ts,
        },
        { merge: true },
      );
      if (usage.memberRef) {
        tx.set(
          usage.memberRef,
          {
            used: Math.max(0, usage.memberUsed - refundAmount),
            period_key: refundPeriodKey,
            updated_at: ts,
          },
          { merge: true },
        );
      }
    }

    tx.update(projRef, {
      analysis_credits_charged: 0,
      analysis_charged_at: null,
      analysis_billing_owner_id: null,
      analysis_period_key: null,
      updated_at: ts,
    });

    if (userRef) {
      const usedSeconds = Math.max(1, Math.round(durationSec));
      tx.update(userRef, {
        monthly_sec_used: Math.max(0, prevSecUsed - usedSeconds),
      });
    }

    return { refunded: refundAmount, alreadyRefunded: false };
  });
}

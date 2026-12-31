import { NextResponse } from "next/server";
import {
  computeMemberCapAvailability,
  getEffectiveMonthlyCredits,
  getEffectiveSeatCap,
  getPlanConfig,
  isAdminEmail,
  type PlanDefinition,
  type PlanTier,
  resolveCreditPeriodKey,
  resolveUserSubscriptionEntitlement,
  type SubscriptionEntitlementResult,
  type TeamRole,
} from "@clipstack/shared";
import {
  COLLECTIONS,
  creditCounterKey,
  nowIso,
} from "@clipstack/shared/firestore";
import { getJsonFromS3 } from "@clipstack/shared/storage";
import { db } from "@/lib/db";

export interface TeamSummary {
  id: string;
  name: string;
  owner_user_id: string;
  role: TeamRole;
  monthly_credit_cap: number | null;
}

export interface RemovedTeamNotice {
  teamId: string;
  teamName: string;
  removedAt: string;
}

export class TeamAccessRemovedError extends Error {
  readonly teamId: string;
  readonly teamName: string;

  constructor(teamId: string, teamName: string) {
    super(
      `You no longer have access to ${teamName}. Your personal workspace and projects are unaffected.`,
    );
    this.name = "TeamAccessRemovedError";
    this.teamId = teamId;
    this.teamName = teamName;
  }
}

export function getPendingRemovedTeamNotice(
  userData?: Record<string, unknown> | null,
): RemovedTeamNotice | null {
  const raw = userData?.removed_team_notice;
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.dismissed_at) return null;
  const teamId = typeof obj.team_id === "string" ? obj.team_id.trim() : "";
  const teamName = typeof obj.team_name === "string" ? obj.team_name.trim() : "";
  if (!teamId || !teamName) return null;
  return {
    teamId,
    teamName,
    removedAt: typeof obj.removed_at === "string" ? obj.removed_at : "",
  };
}

export async function getUserRemovedTeamNotice(
  userId: string,
): Promise<RemovedTeamNotice | null> {
  if (!userId) return null;
  const snap = await db.collection(COLLECTIONS.users).doc(userId).get();
  if (!snap.exists) return null;
  return getPendingRemovedTeamNotice(snap.data() as Record<string, unknown>);
}

export async function getRemovedTeamNoticeForProject(
  userId: string,
  projectId: string,
): Promise<RemovedTeamNotice | null> {
  if (!userId || !projectId) return null;
  const [projSnap, userSnap] = await Promise.all([
    db.collection(COLLECTIONS.projects).doc(projectId).get(),
    db.collection(COLLECTIONS.users).doc(userId).get(),
  ]);
  if (!projSnap.exists || !userSnap.exists) return null;
  const projTeamId = String(projSnap.data()?.team_id ?? "").trim();
  if (!projTeamId) return null;
  const raw = (userSnap.data() as Record<string, unknown>)?.removed_team_notice;
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const noticeTeamId = typeof obj.team_id === "string" ? obj.team_id.trim() : "";
  const noticeTeamName =
    typeof obj.team_name === "string" ? obj.team_name.trim() : "";
  if (!noticeTeamId || noticeTeamId !== projTeamId) return null;
  return {
    teamId: noticeTeamId,
    teamName: noticeTeamName || "this team",
    removedAt: typeof obj.removed_at === "string" ? obj.removed_at : "",
  };
}

export async function buildRemovedTeamResponseIfNeeded(
  userId: string,
  projectId: string,
): Promise<NextResponse | null> {
  const removed = await getRemovedTeamNoticeForProject(userId, projectId);
  if (!removed) return null;
  return NextResponse.json(
    {
      error: `You no longer have access to ${removed.teamName}. Your personal workspace and projects are unaffected.`,
      code: "TEAM_ACCESS_REMOVED",
      teamId: removed.teamId,
      teamName: removed.teamName,
    },
    { status: 403 },
  );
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
  memberRemainingCap: number | null;
  memberAvailableCredits: number;
  memberLimitedByPool: boolean;
}

function netLedgerDelta(d: Record<string, unknown>): number {
  const amount = Number(d.amount ?? 0);
  if (!Number.isFinite(amount)) return 0;
  if (amount < 0 || d.reason === "analysis_refund") return -amount;
  return 0;
}

async function readUsageCounterOrLedger(
  key: string,
  fallback: () => FirebaseFirestore.Query,
): Promise<number> {
  const snap = await db.collection(COLLECTIONS.creditUsageCounters).doc(key).get();
  if (snap.exists) {
    const val = Number(snap.data()?.used ?? 0);
    return Number.isFinite(val) ? Math.max(0, val) : 0;
  }
  const ledgerSnap = await fallback().get();
  let sum = 0;
  for (const doc of ledgerSnap.docs) {
    sum += netLedgerDelta(doc.data() as Record<string, unknown>);
  }
  return Math.max(0, sum);
}

export async function persistSubscriptionDowngradeIfNeeded(
  userId: string,
  userData?: Record<string, unknown> | null,
): Promise<SubscriptionEntitlementResult> {
  const initial = resolveUserSubscriptionEntitlement(userData);
  if (!initial.needsDowngrade || !userId) return initial;

  try {
    return await db.runTransaction(async (tx) => {
      const ref = db.collection(COLLECTIONS.users).doc(userId);
      const snap = await tx.get(ref);
      if (!snap.exists) return initial;
      const fresh = (snap.data() ?? {}) as Record<string, unknown>;
      const check = resolveUserSubscriptionEntitlement(fresh);
      if (!check.needsDowngrade) return check;

      const nextStatus =
        check.downgradeReason === "cancelled"
          ? "cancelled"
          : check.downgradeReason === "past_due_expired"
            ? "past_due"
            : "expired";

      const patch: Record<string, unknown> = {
        plan_tier: "free",
        subscription_status: nextStatus,
        had_paid_plan: true,
      };
      if (!fresh.downgraded_from_paid_at) {
        patch.downgraded_from_paid_at = nowIso();
      }
      tx.update(ref, patch);

      return resolveUserSubscriptionEntitlement({
        ...fresh,
        ...patch,
      });
    });
  } catch (err) {
    console.warn(
      `[workspace] Failed to persist subscription downgrade for ${userId}:`,
      err instanceof Error ? err.message : err,
    );
    return initial;
  }
}

async function readOwnerPoolUsage(
  billingOwnerId: string,
  teamId: string | null,
  periodKey: string,
): Promise<number> {
  const ownerKey = creditCounterKey({
    kind: "owner",
    ownerUserId: billingOwnerId,
    periodKey,
  });
  const ownerSnap = await db
    .collection(COLLECTIONS.creditUsageCounters)
    .doc(ownerKey)
    .get();
  if (ownerSnap.exists) {
    const val = Number(ownerSnap.data()?.used ?? 0);
    return Number.isFinite(val) ? Math.max(0, val) : 0;
  }

  // Fallback for pre-migration counters: combine legacy personal + team counter without double-counting
  const [legacyUserSnap, legacyTeamSnap] = await Promise.all([
    db
      .collection(COLLECTIONS.creditUsageCounters)
      .doc(creditCounterKey({ kind: "user", userId: billingOwnerId, periodKey }))
      .get(),
    teamId
      ? db
          .collection(COLLECTIONS.creditUsageCounters)
          .doc(creditCounterKey({ kind: "team", teamId, periodKey }))
          .get()
      : Promise.resolve(null),
  ]);
  if (legacyUserSnap.exists || legacyTeamSnap?.exists) {
    const uVal = legacyUserSnap.exists
      ? Math.max(0, Number(legacyUserSnap.data()?.used ?? 0) || 0)
      : 0;
    const tVal = legacyTeamSnap?.exists
      ? Math.max(0, Number(legacyTeamSnap.data()?.used ?? 0) || 0)
      : 0;
    return uVal + tVal;
  }

  const [ownerLedgerSnap, personalLedgerSnap, teamLedgerSnap] = await Promise.all([
    db
      .collection(COLLECTIONS.creditLedger)
      .where("billing_owner_id", "==", billingOwnerId)
      .where("period_key", "==", periodKey)
      .get(),
    db
      .collection(COLLECTIONS.creditLedger)
      .where("user_id", "==", billingOwnerId)
      .where("team_id", "==", null)
      .where("period_key", "==", periodKey)
      .get(),
    teamId
      ? db
          .collection(COLLECTIONS.creditLedger)
          .where("team_id", "==", teamId)
          .where("period_key", "==", periodKey)
          .get()
      : Promise.resolve(null),
  ]);

  const seen = new Set<string>();
  let sum = 0;
  for (const snap of [ownerLedgerSnap, personalLedgerSnap, teamLedgerSnap]) {
    if (!snap) continue;
    for (const doc of snap.docs) {
      if (seen.has(doc.id)) continue;
      seen.add(doc.id);
      sum += netLedgerDelta(doc.data() as Record<string, unknown>);
    }
  }
  return Math.max(0, sum);
}

export async function getUserPlanAndCreditSummary(
  userId: string,
  requestedTeamId?: string | null,
): Promise<PlanAndCreditSummary> {
  const userSnap = await db.collection(COLLECTIONS.users).doc(userId).get();
  if (!userSnap.exists) {
    throw new Error("User not found");
  }
  const userRow = userSnap.data() as Record<string, unknown>;

  const personalEntitlement = await persistSubscriptionDowngradeIfNeeded(
    userSnap.id,
    userRow,
  );
  const personalPlanTier = personalEntitlement.effectivePlanTier;
  let planTier = personalPlanTier;
  let extraSeats = Math.max(0, Number(userRow.extra_seats ?? 0) || 0);
  let billingOwnerId = userSnap.id;
  let billingOwnerRow: Record<string, unknown> = userRow;
  let team: TeamSummary | null = null;
  let memberRole: TeamRole = "owner";
  let memberMonthlyCap: number | null = null;

  if (requestedTeamId !== null) {
    const memberSnap = requestedTeamId
      ? await db
          .collection(COLLECTIONS.teamMembers)
          .where("user_id", "==", userId)
          .where("team_id", "==", requestedTeamId)
          .limit(1)
          .get()
      : await db
          .collection(COLLECTIONS.teamMembers)
          .where("user_id", "==", userId)
          .get();

    const memberDocs = memberSnap.docs
      .map((d): Record<string, unknown> => ({ id: d.id, ...(d.data() as Record<string, unknown>) }))
      .sort((a, b) => {
        const aOwner = a.role === "owner" ? 1 : 0;
        const bOwner = b.role === "owner" ? 1 : 0;
        if (aOwner !== bOwner) return bOwner - aOwner;
        return String(a.created_at ?? "").localeCompare(String(b.created_at ?? ""));
      });

    const mDoc = memberDocs[0];
    if (mDoc) {
      const tId = String(mDoc.team_id ?? "");
      const teamSnap = await db.collection(COLLECTIONS.teams).doc(tId).get();
      if (teamSnap.exists) {
        const tData = teamSnap.data() as Record<string, unknown>;
        const ownerUserId = String(tData.owner_user_id ?? "");
        const ownerSnap = ownerUserId
          ? await db.collection(COLLECTIONS.users).doc(ownerUserId).get()
          : null;
        const ownerData = (ownerSnap?.data() ?? {}) as Record<string, unknown>;
        const role = (mDoc.role as TeamRole) || "viewer";
        const cap =
          mDoc.monthly_credit_cap !== null && mDoc.monthly_credit_cap !== undefined
            ? Number(mDoc.monthly_credit_cap)
            : null;
        team = {
          id: teamSnap.id,
          name: String(tData.name ?? ""),
          owner_user_id: ownerUserId,
          role,
          monthly_credit_cap: cap !== null && Number.isFinite(cap) ? cap : null,
        };
        const ownerEntitlement = await persistSubscriptionDowngradeIfNeeded(
          ownerUserId || userSnap.id,
          ownerData,
        );
        planTier = ownerEntitlement.effectivePlanTier;
        extraSeats = Math.max(0, Number(ownerData.extra_seats ?? 0) || 0);
        billingOwnerId = ownerUserId || userSnap.id;
        billingOwnerRow = ownerSnap?.exists ? ownerData : userRow;
        memberRole = role;
        memberMonthlyCap = team.monthly_credit_cap;
      }
    } else if (requestedTeamId) {
      const removedNoticeRaw = userRow.removed_team_notice;
      if (removedNoticeRaw && typeof removedNoticeRaw === "object") {
        const obj = removedNoticeRaw as Record<string, unknown>;
        if (String(obj.team_id ?? "").trim() === requestedTeamId) {
          throw new TeamAccessRemovedError(
            requestedTeamId,
            String(obj.team_name ?? "").trim() || "this team",
          );
        }
      }
      throw new Error("Team not found or access denied");
    }
  }

  const periodKey = resolveCreditPeriodKey(billingOwnerRow);
  let usedCreditsThisMonth = 0;
  let memberUsedThisMonth = 0;

  if (team) {
    const [poolUsed, memberUsed] = await Promise.all([
      readOwnerPoolUsage(billingOwnerId, team.id, periodKey),
      readUsageCounterOrLedger(
        creditCounterKey({
          kind: "team_member",
          teamId: team.id,
          userId,
          periodKey,
        }),
        () =>
          db
            .collection(COLLECTIONS.creditLedger)
            .where("team_id", "==", team.id)
            .where("user_id", "==", userId)
            .where("period_key", "==", periodKey),
      ),
    ]);
    usedCreditsThisMonth = poolUsed;
    memberUsedThisMonth = memberUsed;
  } else {
    usedCreditsThisMonth = await readOwnerPoolUsage(billingOwnerId, null, periodKey);
    memberUsedThisMonth = usedCreditsThisMonth;
  }

  const planConfig = getPlanConfig(planTier);
  const monthlyCreditsTotal = getEffectiveMonthlyCredits(planTier, extraSeats);
  const seatCap = getEffectiveSeatCap(planTier, extraSeats);
  const remainingCredits = Math.max(0, monthlyCreditsTotal - usedCreditsThisMonth);
  const capInfo = computeMemberCapAvailability({
    poolRemaining: remainingCredits,
    memberMonthlyCap: team ? memberMonthlyCap : null,
    memberUsed: team ? memberUsedThisMonth : usedCreditsThisMonth,
  });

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
    memberRemainingCap: capInfo.remainingCap,
    memberAvailableCredits: capInfo.available,
    memberLimitedByPool: capInfo.limitedByPool,
  };
}

export interface UserWorkspaceSummaries {
  personal: PlanAndCreditSummary;
  team: PlanAndCreditSummary | null;
}

/**
 * Resolves BOTH the user's Personal workspace summary (always their own plan
 * and own remaining credits) and their Team workspace summary (the team
 * owner's plan and shared pool, or null if the user is not in a team).
 */
export async function getUserWorkspaceSummaries(
  userId: string,
): Promise<UserWorkspaceSummaries> {
  const [personal, maybeTeam] = await Promise.all([
    getUserPlanAndCreditSummary(userId, null),
    getUserPlanAndCreditSummary(userId),
  ]);
  return {
    personal,
    team: maybeTeam.team ? maybeTeam : null,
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
    face_track_r2_key: string | null;
    analysis_credits_charged: number;
    analysis_charged_at: string | null;
    edit_timeline: unknown;
    edit_timeline_r2_key: string | null;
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
  const includeFaceTrack = options?.includeFaceTrack === true;
  const includeEditTimeline = options?.includeEditTimeline === true;

  const [projSnap, actorSnap] = await Promise.all([
    db.collection(COLLECTIONS.projects).doc(projectId).get(),
    db.collection(COLLECTIONS.users).doc(userId).get(),
  ]);
  if (!projSnap.exists || !actorSnap.exists) return null;

  const p = projSnap.data() as Record<string, unknown>;
  const actor = actorSnap.data() as Record<string, unknown>;
  const ownerId = String(p.user_id ?? "");
  const teamId = typeof p.team_id === "string" && p.team_id ? p.team_id : null;

  let memberRole: TeamRole | null = null;
  let teamData: Record<string, unknown> | null = null;

  if (teamId) {
    const [teamSnap, memberSnap] = await Promise.all([
      db.collection(COLLECTIONS.teams).doc(teamId).get(),
      db
        .collection(COLLECTIONS.teamMembers)
        .where("team_id", "==", teamId)
        .where("user_id", "==", userId)
        .limit(1)
        .get(),
    ]);
    teamData = teamSnap.exists ? (teamSnap.data() as Record<string, unknown>) : null;
    if (!memberSnap.empty) {
      memberRole = (memberSnap.docs[0]!.data().role as TeamRole) || "viewer";
    }
  }

  if (teamId) {
    // Team projects belong to the team, including ones uploaded by a removed member.
    if (!memberRole) {
      return null;
    }
  } else if (ownerId !== userId) {
    // Personal projects belong strictly to their uploader.
    return null;
  }

  const billingOwnerId =
    teamData && typeof teamData.owner_user_id === "string" && teamData.owner_user_id
      ? teamData.owner_user_id
      : ownerId;
  const billingOwnerSnap =
    billingOwnerId === userId
      ? actorSnap
      : await db.collection(COLLECTIONS.users).doc(billingOwnerId).get();
  const billingOwner = (billingOwnerSnap.data() ?? {}) as Record<string, unknown>;

  const faceTrackKey =
    typeof p.face_track_r2_key === "string" && p.face_track_r2_key
      ? p.face_track_r2_key
      : null;
  const editTimelineKey =
    typeof p.edit_timeline_r2_key === "string" && p.edit_timeline_r2_key
      ? p.edit_timeline_r2_key
      : null;

  const [faceTrackData, editTimelineData] = await Promise.all([
    includeFaceTrack && faceTrackKey ? getJsonFromS3(faceTrackKey) : Promise.resolve(null),
    includeEditTimeline && editTimelineKey ? getJsonFromS3(editTimelineKey) : Promise.resolve(null),
  ]);

  const role: TeamRole = teamId ? memberRole! : "owner";

  const ownerEntitlement = await persistSubscriptionDowngradeIfNeeded(
    billingOwnerId,
    billingOwner,
  );
  const effectivePlanTier: PlanTier = isAdminEmail(String(actor.email ?? ""))
    ? "pro"
    : ownerEntitlement.effectivePlanTier;

  return {
    project: {
      id: projSnap.id,
      user_id: ownerId,
      team_id: teamId,
      title: String(p.title ?? ""),
      lens: String(p.lens ?? "auto"),
      custom_prompt: typeof p.custom_prompt === "string" ? p.custom_prompt : null,
      status: String(p.status ?? "uploading"),
      source_r2_key: typeof p.source_r2_key === "string" ? p.source_r2_key : null,
      proxy_r2_key: typeof p.proxy_r2_key === "string" ? p.proxy_r2_key : null,
      audio_r2_key: typeof p.audio_r2_key === "string" ? p.audio_r2_key : null,
      duration_sec:
        p.duration_sec !== null && p.duration_sec !== undefined
          ? String(p.duration_sec)
          : null,
      fps: p.fps !== null && p.fps !== undefined ? String(p.fps) : "30",
      width: p.width !== null && p.width !== undefined ? Number(p.width) : null,
      height: p.height !== null && p.height !== undefined ? Number(p.height) : null,
      error_message: typeof p.error_message === "string" ? p.error_message : null,
      face_track: includeFaceTrack ? (faceTrackData ?? []) : null,
      face_track_r2_key: faceTrackKey,
      analysis_credits_charged: Number(p.analysis_credits_charged ?? 0) || 0,
      analysis_charged_at:
        typeof p.analysis_charged_at === "string" ? p.analysis_charged_at : null,
      edit_timeline: includeEditTimeline ? editTimelineData : null,
      edit_timeline_r2_key: editTimelineKey,
      media_purged_at: typeof p.media_purged_at === "string" ? p.media_purged_at : null,
      progress_percent:
        typeof p.progress_percent === "number" ? p.progress_percent : null,
      progress_label: typeof p.progress_label === "string" ? p.progress_label : null,
      pipeline_run_id: typeof p.pipeline_run_id === "string" ? p.pipeline_run_id : null,
      stage_started_at:
        typeof p.stage_started_at === "string" ? p.stage_started_at : null,
      updated_at: typeof p.updated_at === "string" ? p.updated_at : null,
      created_at: String(p.created_at ?? ""),
    },
    role,
    effectivePlanTier,
    extraSeats: Math.max(0, Number(billingOwner.extra_seats ?? 0) || 0),
    billingOwnerId,
    teamId,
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
  const cutoffIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const snap = await db
    .collection(COLLECTIONS.exportEvents)
    .where("user_id", "==", userId)
    .where("created_at", ">=", cutoffIso)
    .get();
  let totalToday = 0;
  let count4kToday = 0;
  for (const doc of snap.docs) {
    totalToday += 1;
    if (doc.data()?.resolution === "4k") count4kToday += 1;
  }
  return { totalToday, count4kToday };
}

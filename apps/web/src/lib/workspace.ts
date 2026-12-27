import { NextResponse } from "next/server";
import {
  getCurrentPeriodKey,
  getEffectiveMonthlyCredits,
  getEffectiveSeatCap,
  getPlanConfig,
  type PlanDefinition,
  type PlanTier,
  resolveEffectivePlanTier,
  type TeamRole,
} from "@clipstack/shared";
import {
  COLLECTIONS,
  creditCounterKey,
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

export async function getUserPlanAndCreditSummary(
  userId: string,
  requestedTeamId?: string | null,
): Promise<PlanAndCreditSummary> {
  const periodKey = getCurrentPeriodKey();

  const userSnap = await db.collection(COLLECTIONS.users).doc(userId).get();
  if (!userSnap.exists) {
    throw new Error("User not found");
  }
  const userRow = userSnap.data() as Record<string, unknown>;

  const personalPlanTier = resolveEffectivePlanTier(
    String(userRow.plan_tier ?? "free"),
    String(userRow.email ?? ""),
  );
  let planTier = personalPlanTier;
  let extraSeats = Math.max(0, Number(userRow.extra_seats ?? 0) || 0);
  let billingOwnerId = userSnap.id;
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
        planTier = resolveEffectivePlanTier(
          String(ownerData.plan_tier ?? "free"),
          String(ownerData.email ?? ""),
        );
        extraSeats = Math.max(0, Number(ownerData.extra_seats ?? 0) || 0);
        billingOwnerId = ownerUserId || userSnap.id;
        memberRole = role;
        memberMonthlyCap = team.monthly_credit_cap;
      }
    } else if (requestedTeamId) {
      throw new Error("Team not found or access denied");
    }
  }

  let usedCreditsThisMonth = 0;
  let memberUsedThisMonth = 0;

  if (team) {
    const [poolUsed, memberUsed] = await Promise.all([
      readUsageCounterOrLedger(
        creditCounterKey({ kind: "team", teamId: team.id, periodKey }),
        () =>
          db
            .collection(COLLECTIONS.creditLedger)
            .where("team_id", "==", team.id)
            .where("period_key", "==", periodKey),
      ),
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
    usedCreditsThisMonth = await readUsageCounterOrLedger(
      creditCounterKey({ kind: "user", userId, periodKey }),
      () =>
        db
          .collection(COLLECTIONS.creditLedger)
          .where("user_id", "==", userId)
          .where("team_id", "==", null)
          .where("period_key", "==", periodKey),
    );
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

  if (ownerId !== userId && !memberRole) {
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

  const role: TeamRole =
    ownerId === userId && !teamId
      ? "owner"
      : memberRole ?? (ownerId === userId ? "owner" : "viewer");

  const effectivePlanTier =
    resolveEffectivePlanTier(null, String(actor.email ?? "")) === "pro"
      ? "pro"
      : resolveEffectivePlanTier(
          String(billingOwner.plan_tier ?? "free"),
          String(billingOwner.email ?? ""),
        );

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

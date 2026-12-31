import { NextResponse } from "next/server";
import {
  getCurrentPeriodKey,
  getEffectiveMonthlyCredits,
  getEffectiveSeatCap,
  getImportConfig,
  isAdminEmail,
  isProjectProtectedFromFreeCleanup,
  PLAN_CONFIG,
  resolveCreditPeriodKey,
  resolveUserSubscriptionEntitlement,
} from "@clipstack/shared";
import { creditCounterKey } from "@clipstack/shared/firestore";
import { evaluateProjectStuckStatus } from "@/lib/admin-utils";
import { requireAdminUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";

export async function GET(request: Request) {
  try {
    const auth = await requireAdminUser(request);
    if (auth.response) return auth.response;

    const periodKey = getCurrentPeriodKey();
    const nowMs = Date.now();
    const weekAgoMs = nowMs - 7 * 24 * 60 * 60 * 1000;
    const freeRetentionDays = PLAN_CONFIG.free.mediaRetentionDays ?? 30;
    const cleanupCutoffMs = nowMs - freeRetentionDays * 24 * 60 * 60 * 1000;

    const [
      usersSnap,
      teamsSnap,
      teamMembersSnap,
      projectsSnap,
      clipsSnap,
      exportsSnap,
      ledgerSnap,
      countersSnap,
      reportsSnap,
      messagesSnap,
      billingEventsSnap,
      auditLogsSnap,
    ] = await Promise.all([
      db.collection(COLLECTIONS.users).get(),
      db.collection(COLLECTIONS.teams).get(),
      db.collection(COLLECTIONS.teamMembers).get(),
      db.collection(COLLECTIONS.projects).get(),
      db.collection(COLLECTIONS.clips).get(),
      db.collection(COLLECTIONS.exportEvents).get(),
      db
        .collection(COLLECTIONS.creditLedger)
        .where("period_key", "==", periodKey)
        .get(),
      db.collection(COLLECTIONS.creditUsageCounters).get(),
      db.collection(COLLECTIONS.contentReports).get(),
      db.collection(COLLECTIONS.founderMessages).get(),
      db.collection(COLLECTIONS.billingEvents).get(),
      db
        .collection(COLLECTIONS.adminAuditLogs)
        .orderBy("created_at", "desc")
        .limit(40)
        .get()
        .catch(() => ({ docs: [] })),
    ]);

    const usersById = new Map<string, Record<string, unknown>>();
    const teamsById = new Map<string, Record<string, unknown>>();
    const projectsById = new Map<string, Record<string, unknown>>();
    const projectCountByUser = new Map<string, number>();
    const personalCreditsByUser = new Map<string, number>();
    const teamCreditsByUser = new Map<string, number>();
    const teamCreditsByTeam = new Map<string, number>();
    const teamMemberCount = new Map<string, number>();
    const clipCountByProject = new Map<string, number>();
    const paidHistoryUsers = new Set<string>();

    for (const doc of billingEventsSnap.docs) {
      const ev = doc.data() as Record<string, unknown>;
      const tier = String(ev.plan_tier ?? "");
      const uid = String(ev.user_id ?? "");
      if (uid && (tier === "starter" || tier === "pro")) {
        paidHistoryUsers.add(uid);
      }
    }

    let freeUsers = 0;
    let starterUsers = 0;
    let proUsers = 0;
    let activeSubscriptions = 0;
    let suspendedUsers = 0;

    for (const doc of usersSnap.docs) {
      const u: Record<string, unknown> = {
        id: doc.id,
        ...(doc.data() as Record<string, unknown>),
      };
      usersById.set(doc.id, u);
      const ent = resolveUserSubscriptionEntitlement(u);
      const effectiveTier = ent.effectivePlanTier;
      if (effectiveTier === "pro") proUsers += 1;
      else if (effectiveTier === "starter") starterUsers += 1;
      else freeUsers += 1;
      if (ent.hasActiveSubscription) activeSubscriptions += 1;
      if (u.suspended_at) suspendedUsers += 1;
    }

    for (const doc of teamsSnap.docs) {
      teamsById.set(doc.id, {
        id: doc.id,
        ...(doc.data() as Record<string, unknown>),
      });
    }

    for (const doc of teamMembersSnap.docs) {
      const m = doc.data() as Record<string, unknown>;
      const tid = String(m.team_id ?? "");
      if (tid) {
        teamMemberCount.set(tid, (teamMemberCount.get(tid) ?? 0) + 1);
      }
    }

    for (const doc of projectsSnap.docs) {
      const p: Record<string, unknown> = {
        id: doc.id,
        ...(doc.data() as Record<string, unknown>),
      };
      projectsById.set(doc.id, p);
      const uid = String(p.user_id ?? "");
      projectCountByUser.set(uid, (projectCountByUser.get(uid) ?? 0) + 1);
    }

    let totalClipsGenerated = 0;
    let completedClips = 0;
    let remixClips = 0;
    for (const doc of clipsSnap.docs) {
      const c = doc.data() as Record<string, unknown>;
      totalClipsGenerated += 1;
      if (c.status === "completed") completedClips += 1;
      if (Array.isArray(c.segments) && c.segments.length > 1) remixClips += 1;
      const pid = String(c.project_id ?? "");
      clipCountByProject.set(pid, (clipCountByProject.get(pid) ?? 0) + 1);
    }

    let totalExports = 0;
    let exportsLast7d = 0;
    for (const doc of exportsSnap.docs) {
      totalExports += 1;
      const createdMs = Date.parse(String(doc.data().created_at ?? "")) || 0;
      if (createdMs >= weekAgoMs) exportsLast7d += 1;
    }

    const countersById = new Map<string, number>();
    for (const cDoc of countersSnap.docs) {
      const val = Number(cDoc.data()?.used ?? 0);
      if (Number.isFinite(val)) {
        countersById.set(cDoc.id, Math.max(0, val));
      }
    }

    const ownerCombinedCredits = new Map<string, number>();
    for (const doc of ledgerSnap.docs) {
      const l = doc.data() as Record<string, unknown>;
      const uid = String(l.user_id ?? "");
      const teamId =
        typeof l.team_id === "string" && l.team_id.trim() ? l.team_id.trim() : null;
      const amount = Number(l.amount ?? 0);
      if (!Number.isFinite(amount)) continue;
      const delta = amount < 0 || l.reason === "analysis_refund" ? -amount : 0;
      if (delta === 0) continue;
      const billingOwnerId =
        (typeof l.billing_owner_id === "string" && l.billing_owner_id
          ? l.billing_owner_id
          : null) ||
        (teamId
          ? String(teamsById.get(teamId)?.owner_user_id ?? "") || uid
          : uid);
      if (billingOwnerId) {
        ownerCombinedCredits.set(
          billingOwnerId,
          (ownerCombinedCredits.get(billingOwnerId) ?? 0) + delta,
        );
      }
      if (teamId) {
        teamCreditsByTeam.set(teamId, (teamCreditsByTeam.get(teamId) ?? 0) + delta);
        if (uid) {
          teamCreditsByUser.set(uid, (teamCreditsByUser.get(uid) ?? 0) + delta);
        }
      } else if (uid) {
        personalCreditsByUser.set(uid, (personalCreditsByUser.get(uid) ?? 0) + delta);
      }
    }

    const resolveOwnerUsedForAdmin = (
      ownerId: string,
      ownerRow: Record<string, unknown> | undefined,
    ): number => {
      const ownerPeriod = resolveCreditPeriodKey(ownerRow);
      const ownerKey = creditCounterKey({
        kind: "owner",
        ownerUserId: ownerId,
        periodKey: ownerPeriod,
      });
      if (countersById.has(ownerKey)) {
        return countersById.get(ownerKey)!;
      }
      return Math.max(0, ownerCombinedCredits.get(ownerId) ?? 0);
    };

    // Compute strict Free-tier auto-cleanup preview matching cleanup-media.ts rules
    const cleanupEligibleTitles: string[] = [];
    let cleanupEligibleProjectsCount = 0;
    let cleanupEligibleClipsCount = 0;
    for (const p of projectsById.values()) {
      const status = String(p.status ?? "");
      if (["uploading", "ingesting", "transcribing", "analyzing"].includes(status)) {
        continue;
      }
      const createdMs = Date.parse(String(p.created_at ?? ""));
      if (!Number.isFinite(createdMs) || createdMs >= cleanupCutoffMs) continue;

      const ownerId = String(p.user_id ?? "");
      const owner = usersById.get(ownerId);
      const teamId = typeof p.team_id === "string" ? p.team_id : "";
      const team = teamId ? teamsById.get(teamId) : undefined;
      const billingOwnerId =
        team && typeof team.owner_user_id === "string" && team.owner_user_id
          ? team.owner_user_id
          : ownerId;
      const billingOwner = usersById.get(billingOwnerId) ?? owner;

      if (
        isAdminEmail(String(owner?.email ?? "")) ||
        isAdminEmail(String(billingOwner?.email ?? ""))
      ) {
        continue;
      }
      const ent = resolveUserSubscriptionEntitlement(billingOwner);
      if (ent.effectivePlanTier !== "free") continue;
      if (
        isProjectProtectedFromFreeCleanup({
          projectCreatedAt: typeof p.created_at === "string" ? p.created_at : null,
          billingOwner,
          hasPriorPaidEvent: paidHistoryUsers.has(billingOwnerId),
        })
      ) {
        continue;
      }
      cleanupEligibleProjectsCount += 1;
      cleanupEligibleClipsCount += clipCountByProject.get(String(p.id)) ?? 0;
      if (cleanupEligibleTitles.length < 5) {
        cleanupEligibleTitles.push(String(p.title ?? p.id));
      }
    }

    const users = Array.from(usersById.values())
      .sort((a, b) =>
        String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")),
      )
      .slice(0, 250)
      .map((u) => {
        const uid = String(u.id);
        const email = String(u.email ?? "");
        const planTier = String(u.plan_tier ?? "free");
        const ent = resolveUserSubscriptionEntitlement(u);
        return {
          id: uid,
          email,
          plan_tier: planTier,
          subscription_status: ent.status,
          extra_seats: Number(u.extra_seats ?? 0) || 0,
          valid_infringement_count: Number(u.valid_infringement_count ?? 0) || 0,
          repeat_infringer_flagged_at: u.repeat_infringer_flagged_at ?? null,
          suspended_at: u.suspended_at ?? null,
          suspension_reason: u.suspension_reason ?? null,
          created_at: String(u.created_at ?? ""),
          project_count: projectCountByUser.get(uid) ?? 0,
          personal_credits_used_this_month: Math.max(
            0,
            personalCreditsByUser.get(uid) ?? 0,
          ),
          team_credits_used_this_month: Math.max(
            0,
            teamCreditsByUser.get(uid) ?? 0,
          ),
          credits_used_this_month: resolveOwnerUsedForAdmin(uid, u),
          effective_plan_tier: ent.effectivePlanTier,
          is_admin: isAdminEmail(email),
          is_manual_grant: ent.isManualGrant,
        };
      });

    const teams = Array.from(teamsById.values())
      .map((t) => {
        const tid = String(t.id);
        const ownerId = String(t.owner_user_id ?? "");
        const owner = usersById.get(ownerId);
        const ownerEnt = resolveUserSubscriptionEntitlement(owner);
        const extraSeats = Math.max(0, Number(owner?.extra_seats ?? 0) || 0);
        return {
          id: tid,
          name: String(t.name ?? "Team"),
          owner_email: String(owner?.email ?? "unknown"),
          effective_plan_tier: ownerEnt.effectivePlanTier,
          member_count: teamMemberCount.get(tid) ?? 0,
          seat_cap: getEffectiveSeatCap(
            ownerEnt.effectivePlanTier,
            extraSeats,
          ),
          credits_used_this_month: resolveOwnerUsedForAdmin(ownerId, owner),
          credit_pool_total: getEffectiveMonthlyCredits(
            ownerEnt.effectivePlanTier,
            extraSeats,
          ),
        };
      })
      .sort((a, b) => b.credits_used_this_month - a.credits_used_this_month);

    const flaggedUsers = Array.from(usersById.values())
      .filter(
        (u) =>
          (Number(u.valid_infringement_count ?? 0) || 0) > 0 ||
          Boolean(u.repeat_infringer_flagged_at) ||
          Boolean(u.suspended_at),
      )
      .sort((a, b) => {
        const diff =
          (Number(b.valid_infringement_count ?? 0) || 0) -
          (Number(a.valid_infringement_count ?? 0) || 0);
        if (diff !== 0) return diff;
        return String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""));
      })
      .slice(0, 100)
      .map((u) => ({
        id: String(u.id),
        email: String(u.email ?? ""),
        plan_tier: String(u.plan_tier ?? "free"),
        valid_infringement_count: Number(u.valid_infringement_count ?? 0) || 0,
        repeat_infringer_flagged_at: u.repeat_infringer_flagged_at ?? null,
        suspended_at: u.suspended_at ?? null,
        suspension_reason: u.suspension_reason ?? null,
        created_at: String(u.created_at ?? ""),
      }));

    let stuckProjects = 0;
    let failedProjects = 0;
    const mappedProjects = Array.from(projectsById.values()).map((p) => {
      const owner = usersById.get(String(p.user_id ?? ""));
      const status = String(p.status ?? "uploading");
      const stuck = evaluateProjectStuckStatus({
        status,
        stageStartedAt:
          typeof p.stage_started_at === "string" ? p.stage_started_at : null,
        updatedAt: typeof p.updated_at === "string" ? p.updated_at : null,
        createdAt: typeof p.created_at === "string" ? p.created_at : null,
        nowMs,
      });
      if (stuck.isStuck) stuckProjects += 1;
      if (status === "failed") failedProjects += 1;
      return {
        id: String(p.id),
        title: String(p.title ?? ""),
        source_type: String(p.source_type ?? "upload"),
        source_url: p.source_url ?? null,
        status,
        error_message:
          typeof p.error_message === "string" && p.error_message.trim()
            ? p.error_message
            : null,
        duration_sec:
          p.duration_sec !== null && p.duration_sec !== undefined
            ? Number(p.duration_sec)
            : null,
        created_at: String(p.created_at ?? ""),
        updated_at: typeof p.updated_at === "string" ? p.updated_at : null,
        stage_started_at:
          typeof p.stage_started_at === "string" ? p.stage_started_at : null,
        owner_id: String(p.user_id ?? ""),
        owner_email: String(owner?.email ?? ""),
        clip_count: clipCountByProject.get(String(p.id)) ?? 0,
        owner_effective_plan: owner
          ? resolveUserSubscriptionEntitlement(owner).effectivePlanTier
          : "free",
        has_source_video: Boolean(p.source_r2_key),
        has_proxy_video: Boolean(p.proxy_r2_key),
        has_audio_track: Boolean(p.audio_r2_key),
        analysis_credits_charged: Number(p.analysis_credits_charged ?? 0) || 0,
        analysis_charged_at:
          typeof p.analysis_charged_at === "string"
            ? p.analysis_charged_at
            : null,
        is_stuck: stuck.isStuck,
        stuck_minutes: stuck.stuckMinutes,
      };
    });

    const recentProjects = mappedProjects
      .sort((a, b) => {
        if (a.is_stuck !== b.is_stuck) return a.is_stuck ? -1 : 1;
        const aFail = a.status === "failed" ? 1 : 0;
        const bFail = b.status === "failed" ? 1 : 0;
        if (aFail !== bFail) return bFail - aFail;
        return b.created_at.localeCompare(a.created_at);
      })
      .slice(0, 100);

    let openReports = 0;
    const reports = reportsSnap.docs
      .map((doc) => {
        const r = doc.data() as Record<string, unknown>;
        if (r.status === "open") openReports += 1;
        const proj = r.project_id ? projectsById.get(String(r.project_id)) : undefined;
        const user = r.reported_user_id
          ? usersById.get(String(r.reported_user_id))
          : undefined;
        return {
          id: doc.id,
          project_id: r.project_id ?? null,
          reported_user_id: r.reported_user_id ?? null,
          reporter_name: String(r.reporter_name ?? ""),
          reporter_email: String(r.reporter_email ?? ""),
          content_reference: String(r.content_reference ?? ""),
          rights_claim: String(r.rights_claim ?? ""),
          status: String(r.status ?? "open"),
          admin_notes: r.admin_notes ?? null,
          resolved_at: r.resolved_at ?? null,
          created_at: String(r.created_at ?? ""),
          project_title: proj?.title ?? null,
          project_source_type: proj?.source_type ?? null,
          project_source_url: proj?.source_url ?? null,
          project_clip_count: proj
            ? (clipCountByProject.get(String(proj.id)) ?? 0)
            : 0,
          reported_user_email: user?.email ?? null,
          valid_infringement_count: Number(user?.valid_infringement_count ?? 0) || 0,
          repeat_infringer_flagged_at: user?.repeat_infringer_flagged_at ?? null,
          suspended_at: user?.suspended_at ?? null,
        };
      })
      .sort((a, b) => {
        const aOpen = a.status === "open" ? 1 : 0;
        const bOpen = b.status === "open" ? 1 : 0;
        if (aOpen !== bOpen) return bOpen - aOpen;
        return b.created_at.localeCompare(a.created_at);
      })
      .slice(0, 100);

    let unreadMessages = 0;
    const founderMessages = messagesSnap.docs
      .map((doc) => {
        const m = doc.data() as Record<string, unknown>;
        if (m.status === "unread") unreadMessages += 1;
        return {
          id: doc.id,
          user_id: m.user_id ?? null,
          sender_name: String(m.sender_name ?? ""),
          sender_email: String(m.sender_email ?? ""),
          subject: m.subject ?? null,
          message: String(m.message ?? ""),
          source_page: m.source_page ?? null,
          feedback_kind: m.feedback_kind ?? "contact",
          clip_id: m.clip_id ?? null,
          project_id: m.project_id ?? null,
          thumb: m.thumb ?? null,
          star_rating:
            typeof m.star_rating === "number" ? m.star_rating : null,
          public_consent: Boolean(m.public_consent),
          public_approved: Boolean(m.public_approved),
          status: String(m.status ?? "unread"),
          admin_notes: m.admin_notes ?? null,
          created_at: String(m.created_at ?? ""),
        };
      })
      .sort((a, b) => {
        const aUnread = a.status === "unread" ? 1 : 0;
        const bUnread = b.status === "unread" ? 1 : 0;
        if (aUnread !== bUnread) return bUnread - aUnread;
        return b.created_at.localeCompare(a.created_at);
      })
      .slice(0, 100);

    const auditLogs = auditLogsSnap.docs.map((doc) => {
      const a = doc.data() as Record<string, unknown>;
      return {
        id: doc.id,
        action: String(a.action ?? ""),
        admin_email: String(a.admin_email ?? ""),
        target_type: String(a.target_type ?? ""),
        target_id: (a.target_id as string | null | undefined) ?? null,
        target_label: (a.target_label as string | null | undefined) ?? null,
        reason: (a.reason as string | null | undefined) ?? null,
        metadata: (a.metadata as Record<string, unknown> | undefined) ?? {},
        created_at: String(a.created_at ?? ""),
      };
    });

    const singleClips = Math.max(0, totalClipsGenerated - remixClips);
    const totalClipsExported = Math.max(totalExports, completedClips);
    const cfg = getImportConfig();

    return NextResponse.json({
      stats: {
        totalUsers: usersSnap.size,
        freeUsers,
        starterUsers,
        proUsers,
        activeSubscriptions,
        suspendedUsers,
        totalProjects: projectsSnap.size,
        stuckProjects,
        failedProjects,
        totalClipsGenerated,
        singleClips,
        remixClips,
        totalClipsExported,
        completedClips,
        exportsLast7d,
        openReports,
        unreadMessages,
        freeRetentionDays,
      },
      freeCleanupPreview: {
        retentionDays: freeRetentionDays,
        eligibleProjectsCount: cleanupEligibleProjectsCount,
        eligibleClipsCount: cleanupEligibleClipsCount,
        sampleTitles: cleanupEligibleTitles,
      },
      users,
      teams,
      reports,
      flaggedUsers,
      recentProjects,
      founderMessages,
      auditLogs,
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

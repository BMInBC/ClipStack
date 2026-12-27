import { NextResponse } from "next/server";
import {
  getCurrentPeriodKey,
  getImportConfig,
  isAdminEmail,
  PLAN_CONFIG,
  resolveEffectivePlanTier,
} from "@clipstack/shared";
import { requireAdminUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";

export async function GET(request: Request) {
  try {
    const auth = await requireAdminUser(request);
    if (auth.response) return auth.response;

    const periodKey = getCurrentPeriodKey();
    const weekAgoMs = Date.now() - 7 * 24 * 60 * 60 * 1000;

    const [
      usersSnap,
      projectsSnap,
      clipsSnap,
      exportsSnap,
      ledgerSnap,
      reportsSnap,
      messagesSnap,
    ] = await Promise.all([
      db.collection(COLLECTIONS.users).get(),
      db.collection(COLLECTIONS.projects).get(),
      db.collection(COLLECTIONS.clips).get(),
      db.collection(COLLECTIONS.exportEvents).get(),
      db
        .collection(COLLECTIONS.creditLedger)
        .where("period_key", "==", periodKey)
        .get(),
      db.collection(COLLECTIONS.contentReports).get(),
      db.collection(COLLECTIONS.founderMessages).get(),
    ]);

    const usersById = new Map<string, Record<string, unknown>>();
    const projectsById = new Map<string, Record<string, unknown>>();
    const projectCountByUser = new Map<string, number>();
    const creditsUsedByUser = new Map<string, number>();
    const clipCountByProject = new Map<string, number>();

    let freeUsers = 0;
    let starterUsers = 0;
    let proUsers = 0;
    let activeSubscriptions = 0;
    let suspendedUsers = 0;

    for (const doc of usersSnap.docs) {
      const u: Record<string, unknown> = { id: doc.id, ...(doc.data() as Record<string, unknown>) };
      usersById.set(doc.id, u);
      const effectiveTier = resolveEffectivePlanTier(
        String(u.plan_tier ?? "free"),
        String(u.email ?? ""),
      );
      if (effectiveTier === "pro") proUsers += 1;
      else if (effectiveTier === "starter") starterUsers += 1;
      else freeUsers += 1;
      if (u.subscription_status === "active") activeSubscriptions += 1;
      if (u.suspended_at) suspendedUsers += 1;
    }

    for (const doc of projectsSnap.docs) {
      const p: Record<string, unknown> = { id: doc.id, ...(doc.data() as Record<string, unknown>) };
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

    for (const doc of ledgerSnap.docs) {
      const l = doc.data() as Record<string, unknown>;
      const uid = String(l.user_id ?? "");
      const amount = Number(l.amount ?? 0);
      if (!Number.isFinite(amount)) continue;
      if (amount < 0 || l.reason === "analysis_refund") {
        creditsUsedByUser.set(uid, (creditsUsedByUser.get(uid) ?? 0) + -amount);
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
        return {
          id: uid,
          email,
          plan_tier: planTier,
          subscription_status: String(u.subscription_status ?? "inactive"),
          extra_seats: Number(u.extra_seats ?? 0) || 0,
          valid_infringement_count: Number(u.valid_infringement_count ?? 0) || 0,
          repeat_infringer_flagged_at: u.repeat_infringer_flagged_at ?? null,
          suspended_at: u.suspended_at ?? null,
          suspension_reason: u.suspension_reason ?? null,
          created_at: String(u.created_at ?? ""),
          project_count: projectCountByUser.get(uid) ?? 0,
          credits_used_this_month: Math.max(0, creditsUsedByUser.get(uid) ?? 0),
          effective_plan_tier: resolveEffectivePlanTier(planTier, email),
          is_admin: isAdminEmail(email),
        };
      });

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

    const recentProjects = Array.from(projectsById.values())
      .sort((a, b) =>
        String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")),
      )
      .slice(0, 100)
      .map((p) => {
        const owner = usersById.get(String(p.user_id ?? ""));
        const ownerEmail = String(owner?.email ?? "");
        const ownerPlanTier = String(owner?.plan_tier ?? "free");
        return {
          id: String(p.id),
          title: String(p.title ?? ""),
          source_type: String(p.source_type ?? "upload"),
          source_url: p.source_url ?? null,
          status: String(p.status ?? "uploading"),
          duration_sec:
            p.duration_sec !== null && p.duration_sec !== undefined
              ? Number(p.duration_sec)
              : null,
          created_at: String(p.created_at ?? ""),
          owner_id: String(p.user_id ?? ""),
          owner_email: ownerEmail,
          owner_plan_tier: ownerPlanTier,
          clip_count: clipCountByProject.get(String(p.id)) ?? 0,
          owner_effective_plan: resolveEffectivePlanTier(ownerPlanTier, ownerEmail),
        };
      });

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
        totalClipsGenerated,
        singleClips,
        remixClips,
        totalClipsExported,
        completedClips,
        exportsLast7d,
        openReports,
        unreadMessages,
        freeRetentionDays: PLAN_CONFIG.free.mediaRetentionDays ?? 30,
      },
      users,
      reports,
      flaggedUsers,
      recentProjects,
      founderMessages,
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

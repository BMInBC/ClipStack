"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import { Icon } from "@iconify/react";
import { isAdminEmail, type PlanTier } from "@clipstack/shared";
import { useAuth } from "@/components/AuthProvider";
import { StudioNav } from "@/components/StudioNav";
import { formatTimecode } from "@/lib/format";

interface AdminStats {
  totalUsers: number;
  freeUsers: number;
  starterUsers: number;
  proUsers: number;
  activeSubscriptions: number;
  suspendedUsers: number;
  totalProjects: number;
  totalClipsGenerated?: number;
  singleClips?: number;
  remixClips?: number;
  totalClipsExported?: number;
  completedClips?: number;
  exportsLast7d?: number;
  openReports: number;
  unreadMessages?: number;
  freeRetentionDays: number;
}

interface AdminFounderMessageRow {
  id: string;
  user_id: string | null;
  sender_name: string;
  sender_email: string;
  subject: string | null;
  message: string;
  source_page: string | null;
  status: "unread" | "read" | "replied" | "archived";
  admin_notes: string | null;
  created_at: string;
}

interface AdminUserRow {
  id: string;
  email: string;
  plan_tier: PlanTier;
  effective_plan_tier: PlanTier;
  is_admin: boolean;
  subscription_status: string;
  extra_seats: number;
  valid_infringement_count: number;
  repeat_infringer_flagged_at: string | null;
  suspended_at: string | null;
  suspension_reason: string | null;
  created_at: string;
  project_count: number;
  credits_used_this_month: number;
}

interface AdminReportRow {
  id: string;
  project_id: string | null;
  reported_user_id: string | null;
  reporter_name: string;
  reporter_email: string;
  content_reference: string;
  rights_claim: string;
  status: "open" | "valid_removed" | "dismissed";
  admin_notes: string | null;
  created_at: string;
  project_title: string | null;
  project_source_type: string | null;
  project_source_url: string | null;
  reported_user_email: string | null;
  valid_infringement_count: number | null;
  repeat_infringer_flagged_at: string | null;
  suspended_at: string | null;
}

interface FlaggedUserRow {
  id: string;
  email: string;
  plan_tier: string;
  valid_infringement_count: number;
  repeat_infringer_flagged_at: string | null;
  suspended_at: string | null;
  suspension_reason: string | null;
}

interface RecentProjectRow {
  id: string;
  title: string;
  source_type: string | null;
  source_url: string | null;
  status: string;
  duration_sec: number | null;
  clip_count: number;
  owner_id: string;
  owner_email: string;
  owner_effective_plan: PlanTier;
  created_at: string;
}

const PLAN_BADGE: Record<PlanTier, string> = {
  free: "bg-[#ececea] text-[#111111]",
  starter: "bg-[#f2503f]/15 text-[#f2503f]",
  pro: "bg-[#111111] text-white",
};

export default function AdminReportsPage() {
  const { firebaseUser, profile } = useAuth();
  const displayEmail = profile?.email || firebaseUser?.email || "";
  const isAdmin = isAdminEmail(displayEmail);

  const [stats, setStats] = useState<AdminStats | null>(null);
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [reports, setReports] = useState<AdminReportRow[]>([]);
  const [flaggedUsers, setFlaggedUsers] = useState<FlaggedUserRow[]>([]);
  const [recentProjects, setRecentProjects] = useState<RecentProjectRow[]>([]);
  const [founderMessages, setFounderMessages] = useState<AdminFounderMessageRow[]>([]);
  const [threshold, setThreshold] = useState(2);

  const [userSearch, setUserSearch] = useState("");
  const [planFilter, setPlanFilter] = useState<"all" | PlanTier>("all");

  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [runningCleanup, setRunningCleanup] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const [manualProjectId, setManualProjectId] = useState("");
  const [manualReason, setManualReason] = useState("");
  const [manualCountInfringement, setManualCountInfringement] = useState(true);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/admin/reports", { cache: "no-store" });
      const data = (await res.json()) as {
        stats?: AdminStats;
        users?: AdminUserRow[];
        reports?: AdminReportRow[];
        flaggedUsers?: FlaggedUserRow[];
        recentProjects?: RecentProjectRow[];
        founderMessages?: AdminFounderMessageRow[];
        threshold?: number;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || "Failed to load admin console");
      }
      setStats(data.stats ?? null);
      setUsers(data.users ?? []);
      setReports(data.reports ?? []);
      setFlaggedUsers(data.flaggedUsers ?? []);
      setRecentProjects(data.recentProjects ?? []);
      setFounderMessages(data.founderMessages ?? []);
      if (data.threshold) setThreshold(data.threshold);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to load admin data",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isAdmin) {
      void loadData();
    } else {
      setLoading(false);
    }
  }, [isAdmin, loadData]);

  const filteredUsers = useMemo(() => {
    const q = userSearch.trim().toLowerCase();
    return users.filter((u) => {
      if (planFilter !== "all" && u.effective_plan_tier !== planFilter) {
        return false;
      }
      if (q && !u.email.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [users, userSearch, planFilter]);

  const removeProjectNow = async (
    projectId: string,
    opts?: {
      reportId?: string;
      reason?: string;
      markValidInfringement?: boolean;
    },
  ) => {
    setBusyId(opts?.reportId || projectId);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await fetch(`/api/admin/projects/${projectId}/remove`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reportId: opts?.reportId,
          reason: opts?.reason,
          markValidInfringement: opts?.markValidInfringement ?? true,
        }),
      });
      const data = (await res.json()) as {
        deletedObjects?: number;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || "Failed to remove project");
      }
      setStatusMsg(
        `Project ${projectId} removed (${data.deletedObjects ?? 0} storage file(s) deleted).`,
      );
      await loadData();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to remove project",
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleManualRemove = async (e: FormEvent) => {
    e.preventDefault();
    const id = manualProjectId.trim();
    if (!id) return;
    await removeProjectNow(id, {
      reason: manualReason.trim() || undefined,
      markValidInfringement: manualCountInfringement,
    });
    setManualProjectId("");
    setManualReason("");
  };

  const handleUpdateReportStatus = async (
    reportId: string,
    status: "dismissed" | "valid_removed",
  ) => {
    setBusyId(reportId);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/admin/reports/${reportId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error || "Failed to update report");
      await loadData();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to update report",
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleUpdateMessageStatus = async (
    messageId: string,
    status: "read" | "replied" | "archived",
  ) => {
    setBusyId(messageId);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/admin/messages/${messageId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error || "Failed to update message");
      await loadData();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to update message",
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleSuspend = async (
    userId: string,
    action: "suspend" | "unsuspend",
  ) => {
    setBusyId(userId);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/admin/users/${userId}/suspend`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        throw new Error(data.error || "Failed to update account status");
      }
      await loadData();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to update account status",
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleRunFreeCleanup = async () => {
    if (runningCleanup) return;
    setRunningCleanup(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await fetch("/api/admin/cleanup-free", { method: "POST" });
      const data = (await res.json()) as { queued?: boolean; error?: string };
      if (!res.ok) {
        throw new Error(data.error || "Failed to queue Free-tier cleanup");
      }
      setStatusMsg(
        `Free-tier auto-cleanup job queued. Projects older than ${stats?.freeRetentionDays ?? 30} days are deleted automatically by the worker.`,
      );
      await loadData();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to run cleanup",
      );
    } finally {
      setRunningCleanup(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#ececea] text-[#111111]">
      <StudioNav />
      <main className="mx-auto max-w-[1440px] px-4 py-8 sm:px-6 lg:px-8">
        {!isAdmin ? (
          <div className="rounded-[28px] bg-white p-10 text-center shadow-sm">
            <h1 className="text-2xl font-medium">Admin Access Required</h1>
            <p className="mt-2 text-sm text-[#6f6f6d]">
              This admin console is restricted to ClipStack administrators.
            </p>
            <Link
              href="/dashboard"
              className="mt-5 inline-flex rounded-full bg-[#111111] px-5 py-2 text-xs font-medium text-white"
            >
              Return to Dashboard
            </Link>
          </div>
        ) : (
          <div className="space-y-6">
            {/* Header */}
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <p className="font-script text-[18px] text-[#f2503f]">
                  ( Admin Console )
                </p>
                <h1 className="text-3xl font-medium tracking-[-0.03em]">
                  Users, Projects &amp; Rights Moderation
                </h1>
                <p className="mt-1 text-xs text-[#6f6f6d]">
                  Free-tier project history &amp; media automatically clear after{" "}
                  <strong>{stats?.freeRetentionDays ?? 30} days</strong> on
                  worker startup &amp; daily schedule.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  disabled={runningCleanup}
                  onClick={() => void handleRunFreeCleanup()}
                  className="inline-flex items-center gap-1.5 rounded-full border border-black/15 bg-white px-4 py-2 text-xs font-medium text-[#111111] hover:border-[#f2503f] disabled:opacity-50"
                >
                  <Icon
                    icon={
                      runningCleanup
                        ? "solar:refresh-linear"
                        : "solar:trash-bin-minimalistic-linear"
                    }
                    className={`h-3.5 w-3.5 ${runningCleanup ? "animate-spin" : ""}`}
                  />
                  <span>
                    {runningCleanup ? "Queuing..." : "Run Free Auto-Cleanup"}
                  </span>
                </button>
                <Link
                  href="/report"
                  className="rounded-full border border-black/15 bg-white px-4 py-2 text-xs font-medium text-[#111111] hover:border-black/30"
                >
                  Public Report Form →
                </Link>
              </div>
            </div>

            {errorMsg && (
              <div className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
                {errorMsg}
              </div>
            )}
            {statusMsg && (
              <div className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
                {statusMsg}
              </div>
            )}

            {/* KPI Summary Cards */}
            <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <div className="dark-surface-stay rounded-[24px] bg-[#111111] p-5 text-white">
                <p className="font-mono-tech text-[10px] uppercase tracking-wider text-white/55">
                  Total Users
                </p>
                <p className="mt-1 text-3xl font-medium tracking-tight">
                  {stats?.totalUsers ?? "—"}
                </p>
                {stats && (
                  <p className="mt-1.5 text-[11px] text-white/70">
                    {stats.freeUsers} Free · {stats.starterUsers} Starter ·{" "}
                    {stats.proUsers} Pro
                  </p>
                )}
              </div>

              <div className="rounded-[24px] bg-white p-5 shadow-sm">
                <p className="font-mono-tech text-[10px] uppercase tracking-wider text-[#6f6f6d]">
                  Active Subscriptions
                </p>
                <p className="mt-1 text-3xl font-medium tracking-tight text-[#111111]">
                  {stats?.activeSubscriptions ?? "—"}
                </p>
                <p className="mt-1.5 text-[11px] text-[#6f6f6d]">
                  Recurring monthly plans
                </p>
              </div>

              <div className="rounded-[24px] bg-white p-5 shadow-sm">
                <p className="font-mono-tech text-[10px] uppercase tracking-wider text-[#6f6f6d]">
                  Total Projects
                </p>
                <p className="mt-1 text-3xl font-medium tracking-tight text-[#111111]">
                  {stats?.totalProjects ?? "—"}
                </p>
                <p className="mt-1.5 text-[11px] text-[#6f6f6d]">
                  Free clears at {stats?.freeRetentionDays ?? 30}d
                </p>
              </div>

              <div className="rounded-[24px] bg-white p-5 shadow-sm">
                <p className="font-mono-tech text-[10px] uppercase tracking-wider text-[#6f6f6d]">
                  Clips Generated
                </p>
                <p className="mt-1 text-3xl font-medium tracking-tight text-[#111111]">
                  {stats?.totalClipsGenerated ?? "—"}
                </p>
                {stats && (
                  <p className="mt-1.5 text-[11px] text-[#6f6f6d]">
                    {stats.singleClips ?? 0} single · {stats.remixClips ?? 0}{" "}
                    remixes
                  </p>
                )}
              </div>

              <div className="rounded-[24px] bg-white p-5 shadow-sm">
                <p className="font-mono-tech text-[10px] uppercase tracking-wider text-[#6f6f6d]">
                  Clips Exported
                </p>
                <p className="mt-1 text-3xl font-medium tracking-tight text-emerald-700">
                  {stats?.totalClipsExported ?? "—"}
                </p>
                {stats && (
                  <p className="mt-1.5 text-[11px] text-[#6f6f6d]">
                    {stats.exportsLast7d ?? 0} in last 7d ·{" "}
                    {stats.completedClips ?? 0} unique clips
                  </p>
                )}
              </div>

              <div className="rounded-[24px] bg-white p-5 shadow-sm">
                <p className="font-mono-tech text-[10px] uppercase tracking-wider text-[#6f6f6d]">
                  Open Reports
                </p>
                <p className="mt-1 text-3xl font-medium tracking-tight text-[#f2503f]">
                  {stats?.openReports ?? "—"}
                </p>
                <p className="mt-1.5 text-[11px] text-[#6f6f6d]">
                  Pending review ({reports.length} total)
                </p>
              </div>

              <div className="rounded-[24px] bg-white p-5 shadow-sm">
                <p className="font-mono-tech text-[10px] uppercase tracking-wider text-[#6f6f6d]">
                  Unread Founder Messages
                </p>
                <p className="mt-1 text-3xl font-medium tracking-tight text-[#f2503f]">
                  {stats?.unreadMessages ?? 0}
                </p>
                <p className="mt-1.5 text-[11px] text-[#6f6f6d]">
                  Direct inbox ({founderMessages.length} total)
                </p>
              </div>

              <div className="rounded-[24px] bg-white p-5 shadow-sm">
                <p className="font-mono-tech text-[10px] uppercase tracking-wider text-[#6f6f6d]">
                  Suspended Accounts
                </p>
                <p className="mt-1 text-3xl font-medium tracking-tight text-[#111111]">
                  {stats?.suspendedUsers ?? "—"}
                </p>
                <p className="mt-1.5 text-[11px] text-[#6f6f6d]">
                  Strike threshold: {threshold}
                </p>
              </div>
            </section>

            {/* Founder Inbox */}
            <section className="rounded-[28px] bg-white p-6 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-lg font-semibold">
                    Founder Inbox ({founderMessages.length})
                  </h2>
                  <p className="text-xs text-[#6f6f6d]">
                    Direct messages sent from the landing page and studio modal.
                  </p>
                </div>
              </div>

              {founderMessages.length === 0 ? (
                <p className="py-8 text-center text-xs text-[#6f6f6d]">
                  No messages yet. Messages sent via &ldquo;Message founder&rdquo;
                  will appear here.
                </p>
              ) : (
                <div className="mt-4 space-y-3">
                  {founderMessages.map((m) => {
                    const statusClass =
                      m.status === "unread"
                        ? "bg-[#f2503f]/15 text-[#f2503f]"
                        : m.status === "replied"
                          ? "bg-emerald-100 text-emerald-800"
                          : m.status === "archived"
                            ? "bg-black/5 text-[#6f6f6d]"
                            : "bg-[#ececea] text-[#111111]";
                    const replySubject = encodeURIComponent(
                      m.subject
                        ? `Re: ${m.subject}`
                        : "Re: Your message to ClipStack",
                    );
                    return (
                      <article
                        key={m.id}
                        className="rounded-2xl border border-black/10 bg-[#ececea]/40 p-4"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="space-y-0.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className={`rounded-full px-2.5 py-0.5 font-mono-tech text-[10px] font-bold uppercase ${statusClass}`}
                              >
                                {m.status}
                              </span>
                              <span className="text-sm font-semibold text-[#111111]">
                                {m.sender_name}
                              </span>
                              <a
                                href={`mailto:${m.sender_email}?subject=${replySubject}`}
                                className="text-xs text-[#6f6f6d] underline underline-offset-2 hover:text-[#f2503f]"
                              >
                                {m.sender_email}
                              </a>
                            </div>
                            {m.subject && (
                              <p className="text-xs font-medium text-[#111111]">
                                Subject: {m.subject}
                              </p>
                            )}
                          </div>
                          <div className="text-right text-[11px] text-[#6f6f6d]">
                            <p>{new Date(m.created_at).toLocaleString()}</p>
                            {m.source_page && (
                              <p className="font-mono-tech text-[10px]">
                                via {m.source_page}
                              </p>
                            )}
                          </div>
                        </div>

                        <p className="mt-3 whitespace-pre-wrap text-sm leading-relaxed text-[#111111]">
                          {m.message}
                        </p>

                        <div className="mt-3 flex flex-wrap items-center justify-end gap-1.5">
                          <a
                            href={`mailto:${m.sender_email}?subject=${replySubject}`}
                            className="rounded-full bg-[#111111] px-3 py-1 text-[11px] font-semibold text-white hover:bg-[#222222]"
                          >
                            Reply via Email
                          </a>
                          {m.status === "unread" && (
                            <button
                              type="button"
                              disabled={busyId === m.id}
                              onClick={() =>
                                void handleUpdateMessageStatus(m.id, "read")
                              }
                              className="rounded-full border border-black/15 bg-white px-3 py-1 text-[11px] font-medium text-[#111111] hover:border-[#f2503f]/40 disabled:opacity-50"
                            >
                              Mark Read
                            </button>
                          )}
                          {m.status !== "replied" && (
                            <button
                              type="button"
                              disabled={busyId === m.id}
                              onClick={() =>
                                void handleUpdateMessageStatus(m.id, "replied")
                              }
                              className="rounded-full border border-emerald-300 bg-white px-3 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-50 disabled:opacity-50"
                            >
                              Mark Replied
                            </button>
                          )}
                          {m.status !== "archived" && (
                            <button
                              type="button"
                              disabled={busyId === m.id}
                              onClick={() =>
                                void handleUpdateMessageStatus(m.id, "archived")
                              }
                              className="rounded-full border border-black/15 bg-white px-3 py-1 text-[11px] font-medium text-[#6f6f6d] hover:text-[#111111] disabled:opacity-50"
                            >
                              Archive
                            </button>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Users Table */}
            <section className="rounded-[28px] bg-white p-6 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-lg font-semibold">
                    Users Directory ({filteredUsers.length}
                    {users.length !== filteredUsers.length
                      ? ` of ${users.length}`
                      : ""}
                    )
                  </h2>
                  <p className="text-xs text-[#6f6f6d]">
                    All registered accounts, plan tiers, usage, and moderation
                    status.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={userSearch}
                    onChange={(e) => setUserSearch(e.target.value)}
                    placeholder="Filter by email..."
                    className="rounded-xl border border-black/10 bg-[#ececea]/60 px-3 py-1.5 text-xs focus:border-[#f2503f] focus:bg-white focus:outline-none"
                  />
                  <select
                    value={planFilter}
                    onChange={(e) =>
                      setPlanFilter(e.target.value as "all" | PlanTier)
                    }
                    className="rounded-xl border border-black/10 bg-[#ececea]/60 px-3 py-1.5 text-xs focus:border-[#f2503f] focus:bg-white focus:outline-none"
                  >
                    <option value="all">All Plans</option>
                    <option value="free">Free</option>
                    <option value="starter">Starter</option>
                    <option value="pro">Pro</option>
                  </select>
                </div>
              </div>

              <div className="mt-4 overflow-x-auto">
                <table className="w-full min-w-[820px] border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-black/10 font-mono-tech text-[10px] uppercase tracking-wider text-[#6f6f6d]">
                      <th className="py-2.5 pr-4">Email</th>
                      <th className="py-2.5 pr-4">Plan</th>
                      <th className="py-2.5 pr-4">Billing</th>
                      <th className="py-2.5 pr-4">Projects</th>
                      <th className="py-2.5 pr-4">Credits (Mo)</th>
                      <th className="py-2.5 pr-4">Strikes</th>
                      <th className="py-2.5 pr-4">Status</th>
                      <th className="py-2.5 pr-4">Joined</th>
                      <th className="py-2.5 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-black/10">
                    {loading ? (
                      <tr>
                        <td colSpan={9} className="py-6 text-center text-[#6f6f6d]">
                          Loading users...
                        </td>
                      </tr>
                    ) : filteredUsers.length === 0 ? (
                      <tr>
                        <td colSpan={9} className="py-6 text-center text-[#6f6f6d]">
                          No users match the current filter.
                        </td>
                      </tr>
                    ) : (
                      filteredUsers.map((u) => (
                        <tr key={u.id} className="hover:bg-[#ececea]/40">
                          <td className="py-3 pr-4 font-medium text-[#111111]">
                            <span>{u.email}</span>
                            {u.is_admin && (
                              <span className="ml-2 rounded-full bg-[#f2503f] px-2 py-0.5 text-[9px] font-bold uppercase text-white">
                                Admin
                              </span>
                            )}
                          </td>
                          <td className="py-3 pr-4">
                            <span
                              className={`rounded-full px-2.5 py-0.5 text-[10px] font-bold uppercase ${PLAN_BADGE[u.effective_plan_tier]}`}
                            >
                              {u.effective_plan_tier}
                            </span>
                          </td>
                          <td className="py-3 pr-4 text-[#6f6f6d]">
                            {u.subscription_status}
                          </td>
                          <td className="py-3 pr-4 font-mono-tech">
                            {u.project_count}
                          </td>
                          <td className="py-3 pr-4 font-mono-tech">
                            {u.credits_used_this_month}
                          </td>
                          <td className="py-3 pr-4 font-mono-tech">
                            {u.valid_infringement_count}
                          </td>
                          <td className="py-3 pr-4">
                            {u.suspended_at ? (
                              <span className="rounded-full bg-red-600 px-2 py-0.5 text-[10px] font-bold uppercase text-white">
                                Suspended
                              </span>
                            ) : u.repeat_infringer_flagged_at ? (
                              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold uppercase text-amber-900">
                                Flagged
                              </span>
                            ) : (
                              <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold uppercase text-emerald-800">
                                Active
                              </span>
                            )}
                          </td>
                          <td className="py-3 pr-4 text-[#6f6f6d]">
                            {new Date(u.created_at).toLocaleDateString()}
                          </td>
                          <td className="py-3 text-right">
                            {u.is_admin ? (
                              <span className="text-[11px] text-[#9a9a98]">
                                Protected
                              </span>
                            ) : (
                              <button
                                type="button"
                                disabled={busyId === u.id}
                                onClick={() =>
                                  void handleToggleSuspend(
                                    u.id,
                                    u.suspended_at ? "unsuspend" : "suspend",
                                  )
                                }
                                className={`rounded-full px-3 py-1 text-[11px] font-medium ${
                                  u.suspended_at
                                    ? "border border-black/15 bg-white text-[#111111]"
                                    : "border border-red-200 bg-red-50 text-red-700 hover:bg-red-100"
                                }`}
                              >
                                {u.suspended_at ? "Unsuspend" : "Suspend"}
                              </button>
                            )}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Projects Table + Immediate Removal Form */}
            <section className="rounded-[28px] bg-white p-6 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-lg font-semibold">
                    Projects ({recentProjects.length})
                  </h2>
                  <p className="text-xs text-[#6f6f6d]">
                    Inspect recent projects or remove a project and its S3/R2
                    source, proxy, audio, and clip files immediately.
                  </p>
                </div>
              </div>

              <form
                onSubmit={handleManualRemove}
                className="mt-4 grid gap-3 rounded-2xl border border-black/10 bg-[#ececea]/45 p-4 sm:grid-cols-12"
              >
                <input
                  type="text"
                  required
                  value={manualProjectId}
                  onChange={(e) => setManualProjectId(e.target.value)}
                  placeholder="Project UUID (click Prefill below or paste)"
                  className="rounded-xl border border-black/10 bg-white px-3.5 py-2 text-xs sm:col-span-4"
                />
                <input
                  type="text"
                  value={manualReason}
                  onChange={(e) => setManualReason(e.target.value)}
                  placeholder="Reason / notice reference (optional)"
                  className="rounded-xl border border-black/10 bg-white px-3.5 py-2 text-xs sm:col-span-4"
                />
                <label className="flex items-center gap-2 text-xs text-[#6f6f6d] sm:col-span-2">
                  <input
                    type="checkbox"
                    checked={manualCountInfringement}
                    onChange={(e) =>
                      setManualCountInfringement(e.target.checked)
                    }
                    className="h-4 w-4 accent-[#f2503f]"
                  />
                  Count strike
                </label>
                <button
                  type="submit"
                  disabled={!manualProjectId.trim() || busyId !== null}
                  className="rounded-full bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50 sm:col-span-2"
                >
                  Remove Files
                </button>
              </form>

              <div className="mt-4 overflow-x-auto">
                <table className="w-full min-w-[820px] border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-black/10 font-mono-tech text-[10px] uppercase tracking-wider text-[#6f6f6d]">
                      <th className="py-2.5 pr-4">Project</th>
                      <th className="py-2.5 pr-4">Owner</th>
                      <th className="py-2.5 pr-4">Source</th>
                      <th className="py-2.5 pr-4">Duration</th>
                      <th className="py-2.5 pr-4">Clips</th>
                      <th className="py-2.5 pr-4">Status</th>
                      <th className="py-2.5 pr-4">Created</th>
                      <th className="py-2.5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-black/10">
                    {recentProjects.length === 0 ? (
                      <tr>
                        <td colSpan={8} className="py-6 text-center text-[#6f6f6d]">
                          No projects found.
                        </td>
                      </tr>
                    ) : (
                      recentProjects.map((p) => (
                        <tr key={p.id} className="hover:bg-[#ececea]/40">
                          <td className="py-3 pr-4">
                            <p className="max-w-[260px] truncate font-semibold text-[#111111]">
                              {p.title}
                            </p>
                            <p className="font-mono text-[10px] text-[#9a9a98]">
                              {p.id}
                            </p>
                          </td>
                          <td className="py-3 pr-4">
                            <p className="text-[#111111]">{p.owner_email}</p>
                            <span
                              className={`mt-0.5 inline-block rounded-full px-2 py-0.5 text-[9px] font-bold uppercase ${PLAN_BADGE[p.owner_effective_plan]}`}
                            >
                              {p.owner_effective_plan}
                            </span>
                          </td>
                          <td className="py-3 pr-4 text-[#6f6f6d]">
                            {p.source_type || "upload"}
                          </td>
                          <td className="py-3 pr-4 font-mono-tech text-[#6f6f6d]">
                            {p.duration_sec !== null
                              ? formatTimecode(p.duration_sec)
                              : "—"}
                          </td>
                          <td className="py-3 pr-4 font-mono-tech">
                            {p.clip_count}
                          </td>
                          <td className="py-3 pr-4">
                            <span className="rounded-full bg-[#ececea] px-2.5 py-0.5 text-[10px] font-medium text-[#111111]">
                              {p.status}
                            </span>
                          </td>
                          <td className="py-3 pr-4 text-[#6f6f6d]">
                            {new Date(p.created_at).toLocaleDateString()}
                          </td>
                          <td className="py-3 text-right">
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => setManualProjectId(p.id)}
                                className="rounded-full border border-black/15 bg-white px-2.5 py-1 text-[11px] font-medium text-[#111111] hover:border-[#f2503f]"
                              >
                                Prefill
                              </button>
                              <button
                                type="button"
                                disabled={busyId === p.id}
                                onClick={() =>
                                  void removeProjectNow(p.id, {
                                    reason: "Removed by admin",
                                    markValidInfringement: false,
                                  })
                                }
                                className="rounded-full border border-red-200 bg-red-50 px-2.5 py-1 text-[11px] font-medium text-red-700 hover:bg-red-100 disabled:opacity-50"
                              >
                                Remove
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Content Reports Table */}
            <section className="rounded-[28px] bg-white p-6 shadow-sm">
              <h2 className="text-lg font-semibold">
                Content Reports ({reports.length})
              </h2>
              <div className="mt-4 overflow-x-auto">
                <table className="w-full min-w-[820px] border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-black/10 font-mono-tech text-[10px] uppercase tracking-wider text-[#6f6f6d]">
                      <th className="py-2.5 pr-4">Status</th>
                      <th className="py-2.5 pr-4">Reporter</th>
                      <th className="py-2.5 pr-4">Reference / Project</th>
                      <th className="py-2.5 pr-4">Rights Claim</th>
                      <th className="py-2.5 pr-4">Submitted</th>
                      <th className="py-2.5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-black/10">
                    {reports.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="py-6 text-center text-[#6f6f6d]">
                          No rights reports submitted yet.
                        </td>
                      </tr>
                    ) : (
                      reports.map((r) => (
                        <tr key={r.id} className="hover:bg-[#ececea]/40">
                          <td className="py-3 pr-4">
                            <span
                              className={`rounded-full px-2.5 py-0.5 text-[10px] font-bold uppercase ${
                                r.status === "open"
                                  ? "bg-[#f2503f] text-white"
                                  : r.status === "valid_removed"
                                    ? "bg-red-100 text-red-800"
                                    : "bg-black/10 text-[#6f6f6d]"
                              }`}
                            >
                              {r.status}
                            </span>
                          </td>
                          <td className="py-3 pr-4">
                            <p className="font-medium text-[#111111]">
                              {r.reporter_name}
                            </p>
                            <p className="text-[11px] text-[#6f6f6d]">
                              {r.reporter_email}
                            </p>
                          </td>
                          <td className="py-3 pr-4">
                            <p className="max-w-[220px] truncate font-mono text-[11px] text-[#111111]">
                              {r.content_reference}
                            </p>
                            {(r.project_title || r.reported_user_email) && (
                              <p className="text-[11px] text-[#6f6f6d]">
                                {r.project_title || "Matched"}
                                {r.reported_user_email &&
                                  ` • ${r.reported_user_email}`}
                              </p>
                            )}
                          </td>
                          <td className="py-3 pr-4 max-w-[280px] text-[#111111]">
                            {r.rights_claim}
                          </td>
                          <td className="py-3 pr-4 text-[#6f6f6d]">
                            {new Date(r.created_at).toLocaleDateString()}
                          </td>
                          <td className="py-3 text-right">
                            <div className="inline-flex flex-wrap justify-end gap-1.5">
                              {r.project_id && (
                                <button
                                  type="button"
                                  disabled={busyId === r.id}
                                  onClick={() =>
                                    void removeProjectNow(r.project_id!, {
                                      reportId: r.id,
                                      reason: "Removed via rights report",
                                      markValidInfringement: true,
                                    })
                                  }
                                  className="rounded-full bg-red-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-red-700 disabled:opacity-50"
                                >
                                  Remove Files
                                </button>
                              )}
                              {r.status === "open" && (
                                <>
                                  <button
                                    type="button"
                                    disabled={busyId === r.id}
                                    onClick={() =>
                                      void handleUpdateReportStatus(
                                        r.id,
                                        "valid_removed",
                                      )
                                    }
                                    className="rounded-full border border-red-300 bg-white px-2.5 py-1 text-[11px] font-medium text-red-700 hover:bg-red-50"
                                  >
                                    Strike
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busyId === r.id}
                                    onClick={() =>
                                      void handleUpdateReportStatus(
                                        r.id,
                                        "dismissed",
                                      )
                                    }
                                    className="rounded-full border border-black/15 bg-white px-2.5 py-1 text-[11px] font-medium text-[#6f6f6d] hover:text-[#111111]"
                                  >
                                    Dismiss
                                  </button>
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Repeat-Infringer Policy Table */}
            <section className="rounded-[28px] bg-white p-6 shadow-sm">
              <h2 className="text-lg font-semibold">
                Repeat-Infringer Policy Queue (Threshold: {threshold} valid
                reports)
              </h2>
              <div className="mt-4 overflow-x-auto">
                <table className="w-full min-w-[680px] border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-black/10 font-mono-tech text-[10px] uppercase tracking-wider text-[#6f6f6d]">
                      <th className="py-2.5 pr-4">Email</th>
                      <th className="py-2.5 pr-4">Plan</th>
                      <th className="py-2.5 pr-4">Valid Strikes</th>
                      <th className="py-2.5 pr-4">Flagged At</th>
                      <th className="py-2.5 pr-4">Status</th>
                      <th className="py-2.5 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-black/10">
                    {flaggedUsers.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="py-6 text-center text-[#6f6f6d]">
                          No accounts have valid infringement strikes.
                        </td>
                      </tr>
                    ) : (
                      flaggedUsers.map((u) => (
                        <tr key={u.id} className="hover:bg-[#ececea]/40">
                          <td className="py-3 pr-4 font-semibold text-[#111111]">
                            {u.email}
                          </td>
                          <td className="py-3 pr-4 uppercase text-[#6f6f6d]">
                            {u.plan_tier}
                          </td>
                          <td className="py-3 pr-4 font-mono-tech font-bold">
                            {u.valid_infringement_count}
                          </td>
                          <td className="py-3 pr-4 text-[#6f6f6d]">
                            {u.repeat_infringer_flagged_at
                              ? new Date(
                                  u.repeat_infringer_flagged_at,
                                ).toLocaleDateString()
                              : "—"}
                          </td>
                          <td className="py-3 pr-4">
                            {u.suspended_at ? (
                              <span className="rounded-full bg-red-600 px-2.5 py-0.5 text-[10px] font-bold uppercase text-white">
                                Suspended
                              </span>
                            ) : u.repeat_infringer_flagged_at ? (
                              <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[10px] font-bold uppercase text-amber-900">
                                Repeat Infringer
                              </span>
                            ) : (
                              <span className="rounded-full bg-black/10 px-2.5 py-0.5 text-[10px] font-bold uppercase text-[#111111]">
                                Warned
                              </span>
                            )}
                          </td>
                          <td className="py-3 text-right">
                            <button
                              type="button"
                              disabled={busyId === u.id}
                              onClick={() =>
                                void handleToggleSuspend(
                                  u.id,
                                  u.suspended_at ? "unsuspend" : "suspend",
                                )
                              }
                              className={`rounded-full px-3.5 py-1 text-[11px] font-semibold ${
                                u.suspended_at
                                  ? "border border-black/15 bg-white text-[#111111]"
                                  : "bg-[#111111] text-white hover:bg-red-700"
                              }`}
                            >
                              {u.suspended_at ? "Unsuspend" : "Suspend"}
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        )}
      </main>
    </div>
  );
}

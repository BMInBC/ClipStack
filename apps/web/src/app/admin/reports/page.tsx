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
  stuckProjects?: number;
  failedProjects?: number;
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

interface FreeCleanupPreview {
  retentionDays: number;
  eligibleProjectsCount: number;
  eligibleClipsCount: number;
  sampleTitles: string[];
}

interface AdminFounderMessageRow {
  id: string;
  user_id: string | null;
  sender_name: string;
  sender_email: string;
  subject: string | null;
  message: string;
  source_page: string | null;
  feedback_kind?: "contact" | "clip_download" | "milestone_review" | "general_feedback";
  clip_id?: string | null;
  project_id?: string | null;
  thumb?: "up" | "down" | null;
  star_rating?: number | null;
  public_consent?: boolean;
  public_approved?: boolean;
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
  is_manual_grant?: boolean;
  subscription_status: string;
  extra_seats: number;
  valid_infringement_count: number;
  repeat_infringer_flagged_at: string | null;
  suspended_at: string | null;
  suspension_reason: string | null;
  created_at: string;
  project_count: number;
  personal_credits_used_this_month?: number;
  team_credits_used_this_month?: number;
  credits_used_this_month: number;
}

interface AdminTeamRow {
  id: string;
  name: string;
  owner_email: string;
  effective_plan_tier: PlanTier;
  member_count: number;
  credits_used_this_month: number;
  credit_pool_total: number;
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
  project_clip_count?: number;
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
  error_message?: string | null;
  duration_sec: number | null;
  clip_count: number;
  owner_id: string;
  owner_email: string;
  owner_effective_plan: PlanTier;
  created_at: string;
  updated_at?: string | null;
  stage_started_at?: string | null;
  has_source_video?: boolean;
  has_proxy_video?: boolean;
  has_audio_track?: boolean;
  analysis_credits_charged?: number;
  analysis_charged_at?: string | null;
  is_stuck?: boolean;
  stuck_minutes?: number;
}

interface AdminAuditLogRow {
  id: string;
  action: string;
  admin_email: string;
  target_type: string;
  target_id: string | null;
  target_label: string | null;
  reason: string | null;
  metadata?: Record<string, unknown>;
  created_at: string;
}

interface QueueHealthSnapshot {
  name: string;
  waiting: number;
  active: number;
  delayed: number;
  failed: number;
  completed: number;
  paused: boolean;
  workerCount: number;
}

interface FailedJobSummary {
  queue: string;
  id: string;
  name: string;
  projectId: string | null;
  clipId: string | null;
  failedReason: string;
  attemptsMade: number;
  timestamp: string | null;
  finishedOn: string | null;
}

interface HealthResponse {
  status: "healthy" | "degraded" | "no_workers" | "offline";
  checkedAt: string;
  redis: { ok: boolean; latencyMs: number | null; error: string | null };
  queues: QueueHealthSnapshot[];
  totalWorkers: number;
  failedJobs: FailedJobSummary[];
}

interface PendingRemovalTarget {
  projectId: string;
  title: string;
  ownerEmail?: string | null;
  clipCount?: number;
  hasSource?: boolean;
  hasProxy?: boolean;
  hasAudio?: boolean;
  reportId?: string;
  defaultReason?: string;
  defaultCountStrike?: boolean;
  fromManualForm?: boolean;
}

const SEEN_FAILED_JOBS_STORAGE_KEY = "clipstack.admin.seenFailedJobs.v1";

function failedJobKey(job: FailedJobSummary): string {
  return `${job.queue}:${job.id}:${job.finishedOn ?? job.timestamp ?? ""}`;
}

function readSeenFailedJobKeys(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(SEEN_FAILED_JOBS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === "string"));
  } catch {
    return new Set();
  }
}

function writeSeenFailedJobKeys(keys: Set<string>): void {
  if (typeof window === "undefined") return;
  try {
    const arr = Array.from(keys).slice(-200);
    window.localStorage.setItem(SEEN_FAILED_JOBS_STORAGE_KEY, JSON.stringify(arr));
  } catch {
    // ignore storage errors
  }
}

const PLAN_BADGE: Record<PlanTier, string> = {
  free: "bg-black/5 text-text-main dark:bg-white/10 dark:text-zinc-200",
  starter: "bg-[#f2503f]/15 text-[#f2503f]",
  pro: "bg-[#111111] text-white dark:bg-white dark:text-[#111111]",
};

export default function AdminReportsPage() {
  const { firebaseUser, profile } = useAuth();
  const displayEmail = profile?.email || firebaseUser?.email || "";
  const isAdmin = isAdminEmail(displayEmail);

  const [stats, setStats] = useState<AdminStats | null>(null);
  const [cleanupPreview, setCleanupPreview] =
    useState<FreeCleanupPreview | null>(null);
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [teams, setTeams] = useState<AdminTeamRow[]>([]);
  const [reports, setReports] = useState<AdminReportRow[]>([]);
  const [flaggedUsers, setFlaggedUsers] = useState<FlaggedUserRow[]>([]);
  const [recentProjects, setRecentProjects] = useState<RecentProjectRow[]>([]);
  const [founderMessages, setFounderMessages] = useState<AdminFounderMessageRow[]>([]);
  const [auditLogs, setAuditLogs] = useState<AdminAuditLogRow[]>([]);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [loadingHealth, setLoadingHealth] = useState(false);
  const [failedJobsOpen, setFailedJobsOpen] = useState(false);
  const [seenFailedJobKeys, setSeenFailedJobKeys] = useState<Set<string>>(() =>
    readSeenFailedJobKeys(),
  );
  const [threshold, setThreshold] = useState(2);

  const [userSearch, setUserSearch] = useState("");
  const [planFilter, setPlanFilter] = useState<"all" | PlanTier>("all");

  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [runningCleanup, setRunningCleanup] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  // Manual removal form ("Count strike" unticked by default)
  const [manualProjectId, setManualProjectId] = useState("");
  const [manualReason, setManualReason] = useState("");
  const [manualCountInfringement, setManualCountInfringement] = useState(false);

  // Confirmation modals
  const [pendingRemoval, setPendingRemoval] =
    useState<PendingRemovalTarget | null>(null);
  const [modalReason, setModalReason] = useState("");
  const [modalCountStrike, setModalCountStrike] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const [showCleanupConfirm, setShowCleanupConfirm] = useState(false);

  const [pendingStrikeReport, setPendingStrikeReport] =
    useState<AdminReportRow | null>(null);
  const [strikeReason, setStrikeReason] = useState("");
  const [strikeError, setStrikeError] = useState<string | null>(null);

  const loadHealth = useCallback(async () => {
    setLoadingHealth(true);
    try {
      const res = await fetch("/api/admin/health", { cache: "no-store" });
      const data = (await res.json()) as HealthResponse;
      setHealth(data);
    } catch {
      setHealth({
        status: "offline",
        checkedAt: new Date().toISOString(),
        redis: { ok: false, latencyMs: null, error: "Could not reach health endpoint" },
        queues: [],
        totalWorkers: 0,
        failedJobs: [],
      });
    } finally {
      setLoadingHealth(false);
    }
  }, []);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/admin/reports", { cache: "no-store" });
      const data = (await res.json()) as {
        stats?: AdminStats;
        freeCleanupPreview?: FreeCleanupPreview;
        users?: AdminUserRow[];
        teams?: AdminTeamRow[];
        reports?: AdminReportRow[];
        flaggedUsers?: FlaggedUserRow[];
        recentProjects?: RecentProjectRow[];
        founderMessages?: AdminFounderMessageRow[];
        auditLogs?: AdminAuditLogRow[];
        threshold?: number;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || "Failed to load admin console");
      }
      setStats(data.stats ?? null);
      setCleanupPreview(data.freeCleanupPreview ?? null);
      setUsers(data.users ?? []);
      setTeams(data.teams ?? []);
      setReports(data.reports ?? []);
      setFlaggedUsers(data.flaggedUsers ?? []);
      setRecentProjects(data.recentProjects ?? []);
      setFounderMessages(data.founderMessages ?? []);
      setAuditLogs(data.auditLogs ?? []);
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
      void Promise.all([loadData(), loadHealth()]);
    } else {
      setLoading(false);
    }
  }, [isAdmin, loadData, loadHealth]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPendingRemoval(null);
        setShowCleanupConfirm(false);
        setPendingStrikeReport(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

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

  const stuckOrFailedProjects = useMemo(
    () =>
      recentProjects.filter((p) => p.is_stuck || p.status === "failed"),
    [recentProjects],
  );

  const openRemovalModal = (target: PendingRemovalTarget) => {
    setPendingRemoval(target);
    setModalReason(target.defaultReason ?? "");
    setModalCountStrike(target.defaultCountStrike ?? false);
    setModalError(null);
  };

  const confirmRemoveProject = async () => {
    if (!pendingRemoval) return;
    const trimmedReason = modalReason.trim();
    if (modalCountStrike && trimmedReason.length < 3) {
      setModalError(
        "A reason (at least 3 characters) is required when counting a strike.",
      );
      return;
    }

    setBusyId(pendingRemoval.reportId || pendingRemoval.projectId);
    setErrorMsg(null);
    setStatusMsg(null);
    setModalError(null);
    try {
      const res = await fetch(
        `/api/admin/projects/${pendingRemoval.projectId}/remove`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            reportId: pendingRemoval.reportId,
            reason: trimmedReason || undefined,
            markValidInfringement: modalCountStrike,
          }),
        },
      );
      const data = (await res.json()) as {
        deletedObjects?: number;
        deletedClips?: number;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || "Failed to remove project");
      }
      setStatusMsg(
        `Project "${pendingRemoval.title}" removed (${data.deletedObjects ?? 0} storage file(s) and ${data.deletedClips ?? 0} clip(s) deleted). Logged in Admin Audit Log.`,
      );
      if (pendingRemoval.fromManualForm) {
        setManualProjectId("");
        setManualReason("");
        setManualCountInfringement(false);
      }
      setPendingRemoval(null);
      await loadData();
    } catch (err) {
      setModalError(
        err instanceof Error ? err.message : "Failed to remove project",
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleManualRemoveSubmit = (e: FormEvent) => {
    e.preventDefault();
    const id = manualProjectId.trim();
    if (!id) return;
    if (manualCountInfringement && manualReason.trim().length < 3) {
      setErrorMsg(
        "A reason (at least 3 characters) is required when counting a strike.",
      );
      return;
    }
    const matched = recentProjects.find((p) => p.id === id);
    openRemovalModal({
      projectId: id,
      title: matched?.title ?? id,
      ownerEmail: matched?.owner_email ?? null,
      clipCount: matched?.clip_count,
      hasSource: matched?.has_source_video,
      hasProxy: matched?.has_proxy_video,
      hasAudio: matched?.has_audio_track,
      defaultReason: manualReason.trim(),
      defaultCountStrike: manualCountInfringement,
      fromManualForm: true,
    });
  };

  const handleRetryProject = async (project: RecentProjectRow) => {
    setBusyId(`retry-${project.id}`);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await fetch(`/api/admin/projects/${project.id}/retry`, {
        method: "POST",
      });
      const data = (await res.json()) as {
        step?: string;
        removedStaleJobs?: number;
        alreadyCharged?: boolean;
        creditsCharged?: number;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || "Failed to retry project");
      }
      const creditNote = data.alreadyCharged
        ? `no extra credits charged (already charged ${data.creditsCharged ?? 0} cr)`
        : "credits will be checked once when analysis runs";
      setStatusMsg(
        `Retried "${project.title}" from ${data.step ?? "ingest"} (cleared ${data.removedStaleJobs ?? 0} stale job(s); ${creditNote}).`,
      );
      await Promise.all([loadData(), loadHealth()]);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to retry project",
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleDismissReport = async (reportId: string) => {
    setBusyId(reportId);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/admin/reports/${reportId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "dismissed" }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error || "Failed to dismiss report");
      await loadData();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to dismiss report",
      );
    } finally {
      setBusyId(null);
    }
  };

  const confirmStrikeReport = async () => {
    if (!pendingStrikeReport) return;
    if (strikeReason.trim().length < 3) {
      setStrikeError("A reason (at least 3 characters) is required to issue a strike.");
      return;
    }
    setBusyId(pendingStrikeReport.id);
    setStrikeError(null);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/admin/reports/${pendingStrikeReport.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          status: "valid_removed",
          adminNotes: strikeReason.trim(),
        }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error || "Failed to issue strike");
      setPendingStrikeReport(null);
      setStrikeReason("");
      await loadData();
    } catch (err) {
      setStrikeError(
        err instanceof Error ? err.message : "Failed to issue strike",
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleUpdateMessageStatus = async (
    messageId: string,
    patch: {
      status?: "read" | "replied" | "archived";
      publicApproved?: boolean;
    },
  ) => {
    setBusyId(messageId);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/admin/messages/${messageId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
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

  const confirmRunFreeCleanup = async () => {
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
      setShowCleanupConfirm(false);
      setStatusMsg(
        `Free-tier auto-cleanup job queued. Logged in Admin Audit Log. Only Free-only projects older than ${stats?.freeRetentionDays ?? 30} days are affected.`,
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

  const healthBadgeClass =
    health?.status === "healthy"
      ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
      : health?.status === "no_workers" || health?.status === "degraded"
        ? "bg-amber-500/15 text-amber-800 dark:text-amber-300"
        : "bg-red-500/15 text-red-700 dark:text-red-300";

  return (
    <div className="min-h-screen bg-surface-page text-text-main">
      <StudioNav />
      <main className="mx-auto max-w-[1440px] px-4 py-8 sm:px-6 lg:px-8">
        {!isAdmin ? (
          <div className="rounded-[28px] border border-surface-border bg-surface-card p-10 text-center shadow-sm">
            <h1 className="text-2xl font-medium">Admin Access Required</h1>
            <p className="mt-2 text-sm text-text-muted">
              This admin console is restricted to ClipStack administrators.
            </p>
            <Link
              href="/dashboard"
              className="mt-5 inline-flex rounded-full bg-[#111111] px-5 py-2 text-xs font-medium text-white dark:bg-white dark:text-[#111111]"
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
                <p className="mt-1 text-xs text-text-muted">
                  Free-only project history &amp; media automatically clear after{" "}
                  <strong>{stats?.freeRetentionDays ?? 30} days</strong>. Paid,
                  downgraded, and admin projects are always preserved.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  disabled={runningCleanup}
                  onClick={() => setShowCleanupConfirm(true)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-surface-border bg-surface-card px-4 py-2 text-xs font-medium text-text-main hover:border-[#f2503f] disabled:opacity-50"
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
                  className="rounded-full border border-surface-border bg-surface-card px-4 py-2 text-xs font-medium text-text-main hover:border-text-main"
                >
                  Public Report Form →
                </Link>
              </div>
            </div>

            {errorMsg && (
              <div className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-500/40 dark:bg-red-950/40 dark:text-red-200">
                {errorMsg}
              </div>
            )}
            {statusMsg && (
              <div className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800 dark:border-emerald-500/40 dark:bg-emerald-950/40 dark:text-emerald-200">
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

              <div className="rounded-[24px] border border-surface-border bg-surface-card p-5 shadow-sm">
                <p className="font-mono-tech text-[10px] uppercase tracking-wider text-text-muted">
                  Active Subscriptions
                </p>
                <p className="mt-1 text-3xl font-medium tracking-tight text-text-main">
                  {stats?.activeSubscriptions ?? "—"}
                </p>
                <p className="mt-1.5 text-[11px] text-text-muted">
                  Recurring paid plans
                </p>
              </div>

              <div className="rounded-[24px] border border-surface-border bg-surface-card p-5 shadow-sm">
                <p className="font-mono-tech text-[10px] uppercase tracking-wider text-text-muted">
                  Total Projects
                </p>
                <p className="mt-1 text-3xl font-medium tracking-tight text-text-main">
                  {stats?.totalProjects ?? "—"}
                </p>
                <p className="mt-1.5 text-[11px] text-text-muted">
                  {stats?.stuckProjects ?? 0} stuck · {stats?.failedProjects ?? 0}{" "}
                  failed
                </p>
              </div>

              <div className="rounded-[24px] border border-surface-border bg-surface-card p-5 shadow-sm">
                <p className="font-mono-tech text-[10px] uppercase tracking-wider text-text-muted">
                  Clips Generated
                </p>
                <p className="mt-1 text-3xl font-medium tracking-tight text-text-main">
                  {stats?.totalClipsGenerated ?? "—"}
                </p>
                {stats && (
                  <p className="mt-1.5 text-[11px] text-text-muted">
                    {stats.singleClips ?? 0} single · {stats.remixClips ?? 0}{" "}
                    remixes
                  </p>
                )}
              </div>

              <div className="rounded-[24px] border border-surface-border bg-surface-card p-5 shadow-sm">
                <p className="font-mono-tech text-[10px] uppercase tracking-wider text-text-muted">
                  Clips Exported
                </p>
                <p className="mt-1 text-3xl font-medium tracking-tight text-emerald-700 dark:text-emerald-400">
                  {stats?.totalClipsExported ?? "—"}
                </p>
                {stats && (
                  <p className="mt-1.5 text-[11px] text-text-muted">
                    {stats.exportsLast7d ?? 0} in last 7d ·{" "}
                    {stats.completedClips ?? 0} unique clips
                  </p>
                )}
              </div>

              <div className="rounded-[24px] border border-surface-border bg-surface-card p-5 shadow-sm">
                <p className="font-mono-tech text-[10px] uppercase tracking-wider text-text-muted">
                  Open Reports
                </p>
                <p className="mt-1 text-3xl font-medium tracking-tight text-[#f2503f]">
                  {stats?.openReports ?? "—"}
                </p>
                <p className="mt-1.5 text-[11px] text-text-muted">
                  Pending review ({reports.length} total)
                </p>
              </div>

              <div className="rounded-[24px] border border-surface-border bg-surface-card p-5 shadow-sm">
                <p className="font-mono-tech text-[10px] uppercase tracking-wider text-text-muted">
                  Unread Founder Messages
                </p>
                <p className="mt-1 text-3xl font-medium tracking-tight text-[#f2503f]">
                  {stats?.unreadMessages ?? 0}
                </p>
                <p className="mt-1.5 text-[11px] text-text-muted">
                  Direct inbox ({founderMessages.length} total)
                </p>
              </div>

              <div className="rounded-[24px] border border-surface-border bg-surface-card p-5 shadow-sm">
                <p className="font-mono-tech text-[10px] uppercase tracking-wider text-text-muted">
                  Suspended Accounts
                </p>
                <p className="mt-1 text-3xl font-medium tracking-tight text-text-main">
                  {stats?.suspendedUsers ?? "—"}
                </p>
                <p className="mt-1.5 text-[11px] text-text-muted">
                  Strike threshold: {threshold}
                </p>
              </div>
            </section>

            {/* Worker & Queue Health */}
            <section className="rounded-[28px] border border-surface-border bg-surface-card p-6 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3">
                  <h2 className="text-lg font-semibold">
                    Worker &amp; Queue Health
                  </h2>
                  {health && (
                    <span
                      className={`rounded-full px-2.5 py-0.5 font-mono-tech text-[10px] font-bold uppercase ${healthBadgeClass}`}
                    >
                      {health.status.replace("_", " ")}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  disabled={loadingHealth}
                  onClick={() => void loadHealth()}
                  className="inline-flex items-center gap-1.5 rounded-full border border-surface-border bg-surface-raised px-3.5 py-1.5 text-xs font-medium text-text-main hover:border-text-main disabled:opacity-50"
                >
                  <Icon
                    icon="solar:refresh-linear"
                    className={`h-3.5 w-3.5 ${loadingHealth ? "animate-spin" : ""}`}
                  />
                  Refresh Health
                </button>
              </div>

              {!health ? (
                <p className="mt-3 text-xs text-text-muted">
                  Checking Redis &amp; BullMQ queues...
                </p>
              ) : (
                <div className="mt-4 space-y-4">
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div className="rounded-2xl border border-surface-border bg-surface-raised/60 p-4">
                      <p className="font-mono-tech text-[10px] uppercase tracking-wider text-text-muted">
                        Redis
                      </p>
                      <p className="mt-1 text-sm font-semibold text-text-main">
                        {health.redis.ok
                          ? `Connected (${health.redis.latencyMs ?? 0}ms)`
                          : "Offline"}
                      </p>
                      {health.redis.error && (
                        <p className="mt-1 text-[11px] text-red-600 dark:text-red-300">
                          {health.redis.error}
                        </p>
                      )}
                    </div>

                    <div className="rounded-2xl border border-surface-border bg-surface-raised/60 p-4">
                      <p className="font-mono-tech text-[10px] uppercase tracking-wider text-text-muted">
                        Active Workers
                      </p>
                      <p className="mt-1 text-sm font-semibold text-text-main">
                        {health.totalWorkers} connected
                      </p>
                      <p className="mt-1 text-[11px] text-text-muted">
                        Checked {new Date(health.checkedAt).toLocaleTimeString()}
                      </p>
                    </div>

                    <div className="rounded-2xl border border-surface-border bg-surface-raised/60 p-4">
                      <p className="font-mono-tech text-[10px] uppercase tracking-wider text-text-muted">
                        Recent Failed Jobs
                      </p>
                      <p className="mt-1 text-sm font-semibold text-text-main">
                        {health.failedJobs.length} shown
                      </p>
                      <p className="mt-1 text-[11px] text-text-muted">
                        Across fast &amp; render queues
                      </p>
                    </div>
                  </div>

                  {health.queues.length > 0 && (
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[600px] border-collapse text-left text-xs">
                        <thead>
                          <tr className="border-b border-surface-border font-mono-tech text-[10px] uppercase tracking-wider text-text-muted">
                            <th className="py-2 pr-4">Queue</th>
                            <th className="py-2 pr-4">Workers</th>
                            <th className="py-2 pr-4">Waiting</th>
                            <th className="py-2 pr-4">Active</th>
                            <th className="py-2 pr-4">Delayed</th>
                            <th className="py-2 pr-4">Failed</th>
                            <th className="py-2 pr-4">Completed</th>
                            <th className="py-2">State</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-surface-border">
                          {health.queues.map((q) => (
                            <tr key={q.name}>
                              <td className="py-2.5 pr-4 font-mono font-semibold text-text-main">
                                {q.name}
                              </td>
                              <td className="py-2.5 pr-4 font-mono-tech">
                                {q.workerCount}
                              </td>
                              <td className="py-2.5 pr-4 font-mono-tech">
                                {q.waiting}
                              </td>
                              <td className="py-2.5 pr-4 font-mono-tech">
                                {q.active}
                              </td>
                              <td className="py-2.5 pr-4 font-mono-tech">
                                {q.delayed}
                              </td>
                              <td
                                className={`py-2.5 pr-4 font-mono-tech font-semibold ${
                                  q.failed > 0
                                    ? "text-red-600 dark:text-red-300"
                                    : ""
                                }`}
                              >
                                {q.failed}
                              </td>
                              <td className="py-2.5 pr-4 font-mono-tech text-text-muted">
                                {q.completed}
                              </td>
                              <td className="py-2.5">
                                {q.paused ? "Paused" : "Running"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {health.failedJobs.length > 0 && (() => {
                    const unseenFailedCount = health.failedJobs.reduce(
                      (count, job) =>
                        seenFailedJobKeys.has(failedJobKey(job)) ? count : count + 1,
                      0,
                    );
                    const handleToggleFailedJobs = () => {
                      const nextOpen = !failedJobsOpen;
                      setFailedJobsOpen(nextOpen);
                      if (nextOpen && health.failedJobs.length > 0) {
                        const updated = new Set(seenFailedJobKeys);
                        for (const job of health.failedJobs) {
                          updated.add(failedJobKey(job));
                        }
                        setSeenFailedJobKeys(updated);
                        writeSeenFailedJobKeys(updated);
                      }
                    };

                    return (
                      <div className="rounded-2xl border border-red-200/70 bg-red-50/40 dark:border-red-500/30 dark:bg-red-950/20">
                        <button
                          type="button"
                          aria-expanded={failedJobsOpen}
                          onClick={handleToggleFailedJobs}
                          className="flex w-full items-center justify-between gap-3 rounded-2xl px-4 py-3 text-left transition hover:bg-red-100/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 dark:hover:bg-red-900/20"
                        >
                          <div className="flex items-center gap-2.5">
                            <span className="font-mono-tech text-[11px] font-bold uppercase tracking-wider text-red-700 dark:text-red-300">
                              Failed Jobs ({health.failedJobs.length})
                            </span>
                            {!failedJobsOpen && unseenFailedCount > 0 && (
                              <span
                                title={`${unseenFailedCount} new failed ${unseenFailedCount === 1 ? "job" : "jobs"}`}
                                aria-label={`${unseenFailedCount} new failed ${unseenFailedCount === 1 ? "job" : "jobs"}`}
                                className="inline-flex h-5 min-w-[20px] items-center justify-center rounded-full bg-[#f2503f] px-1.5 font-mono-tech text-[11px] font-bold leading-none text-white shadow-sm"
                              >
                                {unseenFailedCount}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 text-[11px] font-medium text-red-700/80 dark:text-red-300/80">
                            <span>{failedJobsOpen ? "Hide" : "Show"}</span>
                            <Icon
                              icon="solar:alt-arrow-down-linear"
                              className={`h-4 w-4 transition-transform ${
                                failedJobsOpen ? "rotate-180" : ""
                              }`}
                            />
                          </div>
                        </button>

                        {failedJobsOpen && (
                          <div className="max-h-[420px] space-y-2 overflow-y-auto border-t border-red-200/70 p-4 text-xs dark:border-red-500/25">
                            {health.failedJobs.map((job) => (
                              <div
                                key={`${job.queue}-${job.id}`}
                                className="rounded-xl border border-surface-border bg-surface-card p-3"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="rounded-full bg-red-500/15 px-2 py-0.5 font-mono-tech text-[10px] font-bold text-red-700 dark:text-red-300">
                                      {job.queue}
                                    </span>
                                    <span className="font-semibold text-text-main">
                                      {job.name}
                                    </span>
                                    {job.projectId && (
                                      <span className="font-mono text-[10px] text-text-muted">
                                        project: {job.projectId}
                                      </span>
                                    )}
                                    <span className="text-[10px] text-text-muted">
                                      attempts: {job.attemptsMade}
                                    </span>
                                  </div>
                                  {job.finishedOn && (
                                    <span className="text-[10px] text-text-muted">
                                      {new Date(job.finishedOn).toLocaleString()}
                                    </span>
                                  )}
                                </div>
                                <p className="mt-1 break-words text-[11px] text-red-700 dark:text-red-300">
                                  {job.failedReason}
                                </p>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>
              )}
            </section>

            {/* Stuck / Failed Projects Attention Strip */}
            {stuckOrFailedProjects.length > 0 && (
              <section className="rounded-[28px] border border-amber-500/35 bg-amber-50/70 p-6 shadow-sm dark:bg-amber-950/25">
                <h2 className="text-lg font-semibold text-amber-950 dark:text-amber-100">
                  Attention Needed: {stuckOrFailedProjects.length} Stuck or Failed
                  Project(s)
                </h2>
                <p className="mt-0.5 text-xs text-amber-900/80 dark:text-amber-200/80">
                  Safe Retry clears stale hung jobs and preserves existing
                  credit charges so users are never charged twice.
                </p>
                <div className="mt-3 space-y-2.5">
                  {stuckOrFailedProjects.map((p) => (
                    <div
                      key={p.id}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-surface-border bg-surface-card p-4 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`rounded-full px-2 py-0.5 font-mono-tech text-[10px] font-bold uppercase ${
                              p.is_stuck
                                ? "bg-amber-500/20 text-amber-900 dark:text-amber-200"
                                : "bg-red-500/15 text-red-700 dark:text-red-300"
                            }`}
                          >
                            {p.is_stuck
                              ? `STUCK (${p.stuck_minutes ?? 0}m)`
                              : "FAILED"}
                          </span>
                          <span className="truncate font-semibold text-text-main">
                            {p.title}
                          </span>
                          <span className="text-text-muted">{p.owner_email}</span>
                          {p.analysis_charged_at && (
                            <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-800 dark:text-emerald-300">
                              Charged {p.analysis_credits_charged ?? 0} cr (won&apos;t
                              re-charge)
                            </span>
                          )}
                        </div>
                        <p className="mt-1 break-words text-[11px] text-red-700 dark:text-red-300">
                          {p.error_message ||
                            `Remained in "${p.status}" stage for ${p.stuck_minutes ?? 0} minutes.`}
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={busyId === `retry-${p.id}` || !p.has_source_video}
                        onClick={() => void handleRetryProject(p)}
                        className="rounded-full bg-[#111111] px-4 py-1.5 text-[11px] font-semibold text-white hover:bg-[#222222] disabled:opacity-50 dark:bg-white dark:text-[#111111]"
                      >
                        {busyId === `retry-${p.id}`
                          ? "Retrying..."
                          : "Safe Retry"}
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* Users Table */}
            <section className="rounded-[28px] border border-surface-border bg-surface-card p-6 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-lg font-semibold">
                    Users Directory ({filteredUsers.length}
                    {users.length !== filteredUsers.length
                      ? ` of ${users.length}`
                      : ""}
                    )
                  </h2>
                  <p className="text-xs text-text-muted">
                    Personal and team credits used this month across all
                    accounts.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={userSearch}
                    onChange={(e) => setUserSearch(e.target.value)}
                    placeholder="Filter by email..."
                    className="rounded-xl border border-surface-border bg-surface-raised px-3 py-1.5 text-xs text-text-main focus:border-[#f2503f] focus:bg-surface-card focus:outline-none"
                  />
                  <select
                    value={planFilter}
                    onChange={(e) =>
                      setPlanFilter(e.target.value as "all" | PlanTier)
                    }
                    className="rounded-xl border border-surface-border bg-surface-raised px-3 py-1.5 text-xs text-text-main focus:border-[#f2503f] focus:bg-surface-card focus:outline-none"
                  >
                    <option value="all">All Plans</option>
                    <option value="free">Free</option>
                    <option value="starter">Starter</option>
                    <option value="pro">Pro</option>
                  </select>
                </div>
              </div>

              <div className="mt-4 overflow-x-auto">
                <table className="w-full min-w-[940px] border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-surface-border font-mono-tech text-[10px] uppercase tracking-wider text-text-muted">
                      <th className="py-2.5 pr-4">Email</th>
                      <th className="py-2.5 pr-4">Plan</th>
                      <th className="py-2.5 pr-4">Billing</th>
                      <th className="py-2.5 pr-4">Projects</th>
                      <th className="py-2.5 pr-4">Personal credits used</th>
                      <th className="py-2.5 pr-4">Team credits used</th>
                      <th className="py-2.5 pr-4">Strikes</th>
                      <th className="py-2.5 pr-4">Status</th>
                      <th className="py-2.5 pr-4">Joined</th>
                      <th className="py-2.5 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-surface-border">
                    {loading ? (
                      <tr>
                        <td
                          colSpan={10}
                          className="py-6 text-center text-text-muted"
                        >
                          Loading users...
                        </td>
                      </tr>
                    ) : filteredUsers.length === 0 ? (
                      <tr>
                        <td
                          colSpan={10}
                          className="py-6 text-center text-text-muted"
                        >
                          No users match the current filter.
                        </td>
                      </tr>
                    ) : (
                      filteredUsers.map((u) => (
                        <tr
                          key={u.id}
                          className="hover:bg-surface-raised/60"
                        >
                          <td className="py-3 pr-4 font-medium text-text-main">
                            <span>{u.email}</span>
                            {u.is_admin && (
                              <span className="ml-2 rounded-full bg-[#f2503f] px-2 py-0.5 text-[9px] font-bold uppercase text-white">
                                Admin
                              </span>
                            )}
                            {u.is_manual_grant && !u.is_admin && (
                              <span className="ml-2 rounded-full bg-indigo-500/15 px-2 py-0.5 text-[9px] font-bold uppercase text-indigo-700 dark:text-indigo-200">
                                Manual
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
                          <td className="py-3 pr-4 text-text-muted">
                            {u.is_admin ? "admin access" : u.subscription_status}
                          </td>
                          <td className="py-3 pr-4 font-mono-tech">
                            {u.project_count}
                          </td>
                          <td className="py-3 pr-4 font-mono-tech">
                            {u.personal_credits_used_this_month ??
                              u.credits_used_this_month}
                          </td>
                          <td className="py-3 pr-4 font-mono-tech">
                            {u.team_credits_used_this_month ?? 0}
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
                              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold uppercase text-amber-900 dark:bg-amber-900/50 dark:text-amber-200">
                                Flagged
                              </span>
                            ) : (
                              <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold uppercase text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200">
                                Active
                              </span>
                            )}
                          </td>
                          <td className="py-3 pr-4 text-text-muted">
                            {new Date(u.created_at).toLocaleDateString()}
                          </td>
                          <td className="py-3 text-right">
                            {u.is_admin ? (
                              <span className="text-[11px] text-text-muted">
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
                                    ? "border border-surface-border bg-surface-card text-text-main"
                                    : "border border-red-200 bg-red-50 text-red-700 hover:bg-red-100 dark:border-red-500/40 dark:bg-red-950/40 dark:text-red-200"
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

            {/* Team Usage Table */}
            <section className="rounded-[28px] border border-surface-border bg-surface-card p-6 shadow-sm">
              <h2 className="text-lg font-semibold">
                Team Usage ({teams.length})
              </h2>
              <p className="text-xs text-text-muted">
                Shared monthly credit consumption by workspace.
              </p>
              <div className="mt-4 overflow-x-auto">
                <table className="w-full min-w-[640px] border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-surface-border font-mono-tech text-[10px] uppercase tracking-wider text-text-muted">
                      <th className="py-2.5 pr-4">Team</th>
                      <th className="py-2.5 pr-4">Owner</th>
                      <th className="py-2.5 pr-4">Plan</th>
                      <th className="py-2.5 pr-4">Members</th>
                      <th className="py-2.5">Credits Used / Pool (mo)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-surface-border">
                    {teams.length === 0 ? (
                      <tr>
                        <td
                          colSpan={5}
                          className="py-6 text-center text-text-muted"
                        >
                          No teams created yet.
                        </td>
                      </tr>
                    ) : (
                      teams.map((t) => (
                        <tr key={t.id}>
                          <td className="py-3 pr-4 font-semibold text-text-main">
                            {t.name}
                          </td>
                          <td className="py-3 pr-4 text-text-muted">
                            {t.owner_email}
                          </td>
                          <td className="py-3 pr-4">
                            <span
                              className={`rounded-full px-2.5 py-0.5 text-[10px] font-bold uppercase ${PLAN_BADGE[t.effective_plan_tier]}`}
                            >
                              {t.effective_plan_tier}
                            </span>
                          </td>
                          <td className="py-3 pr-4 font-mono-tech">
                            {t.member_count}
                          </td>
                          <td className="py-3 font-mono-tech">
                            {t.credits_used_this_month} / {t.credit_pool_total}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Projects Table + Manual Removal Form */}
            <section className="rounded-[28px] border border-surface-border bg-surface-card p-6 shadow-sm">
              <div>
                <h2 className="text-lg font-semibold">
                  Projects ({recentProjects.length})
                </h2>
                <p className="text-xs text-text-muted">
                  Stuck and failed projects float to the top. Every removal asks
                  for confirmation and writes an audit log entry.
                </p>
              </div>

              <form
                onSubmit={handleManualRemoveSubmit}
                className="mt-4 grid gap-3 rounded-2xl border border-surface-border bg-surface-raised/60 p-4 sm:grid-cols-12"
              >
                <input
                  type="text"
                  required
                  value={manualProjectId}
                  onChange={(e) => setManualProjectId(e.target.value)}
                  placeholder="Project UUID (click Prefill below or paste)"
                  className="rounded-xl border border-surface-border bg-surface-card px-3.5 py-2 text-xs text-text-main sm:col-span-4"
                />
                <input
                  type="text"
                  required={manualCountInfringement}
                  value={manualReason}
                  onChange={(e) => setManualReason(e.target.value)}
                  placeholder={
                    manualCountInfringement
                      ? "Reason required when counting a strike *"
                      : "Reason / notice reference (optional)"
                  }
                  className={`rounded-xl border bg-surface-card px-3.5 py-2 text-xs text-text-main sm:col-span-4 ${
                    manualCountInfringement && manualReason.trim().length < 3
                      ? "border-red-400"
                      : "border-surface-border"
                  }`}
                />
                <label className="flex items-center gap-2 text-xs text-text-muted sm:col-span-2">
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
                <table className="w-full min-w-[920px] border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-surface-border font-mono-tech text-[10px] uppercase tracking-wider text-text-muted">
                      <th className="py-2.5 pr-4">Project</th>
                      <th className="py-2.5 pr-4">Owner</th>
                      <th className="py-2.5 pr-4">Source</th>
                      <th className="py-2.5 pr-4">Duration</th>
                      <th className="py-2.5 pr-4">Clips</th>
                      <th className="py-2.5 pr-4">Status / Error</th>
                      <th className="py-2.5 pr-4">Created</th>
                      <th className="py-2.5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-surface-border">
                    {recentProjects.length === 0 ? (
                      <tr>
                        <td
                          colSpan={8}
                          className="py-6 text-center text-text-muted"
                        >
                          No projects found.
                        </td>
                      </tr>
                    ) : (
                      recentProjects.map((p) => (
                        <tr
                          key={p.id}
                          className="hover:bg-surface-raised/60"
                        >
                          <td className="py-3 pr-4">
                            <p className="max-w-[240px] truncate font-semibold text-text-main">
                              {p.title}
                            </p>
                            <p className="font-mono text-[10px] text-text-muted">
                              {p.id}
                            </p>
                          </td>
                          <td className="py-3 pr-4">
                            <p className="text-text-main">{p.owner_email}</p>
                            <span
                              className={`mt-0.5 inline-block rounded-full px-2 py-0.5 text-[9px] font-bold uppercase ${PLAN_BADGE[p.owner_effective_plan]}`}
                            >
                              {p.owner_effective_plan}
                            </span>
                          </td>
                          <td className="py-3 pr-4 text-text-muted">
                            {p.source_type || "upload"}
                          </td>
                          <td className="py-3 pr-4 font-mono-tech text-text-muted">
                            {p.duration_sec !== null
                              ? formatTimecode(p.duration_sec)
                              : "—"}
                          </td>
                          <td className="py-3 pr-4 font-mono-tech">
                            {p.clip_count}
                          </td>
                          <td className="max-w-[240px] py-3 pr-4">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`rounded-full px-2.5 py-0.5 text-[10px] font-medium ${
                                  p.is_stuck
                                    ? "bg-amber-500/20 text-amber-900 dark:text-amber-200"
                                    : p.status === "failed"
                                      ? "bg-red-500/15 text-red-700 dark:text-red-300"
                                      : "bg-surface-raised text-text-main"
                                }`}
                              >
                                {p.is_stuck
                                  ? `${p.status} · STUCK ${p.stuck_minutes ?? 0}m`
                                  : p.status}
                              </span>
                            </div>
                            {p.error_message && (
                              <p className="mt-1 break-words text-[10px] text-red-600 dark:text-red-300">
                                {p.error_message}
                              </p>
                            )}
                          </td>
                          <td className="py-3 pr-4 text-text-muted">
                            {new Date(p.created_at).toLocaleDateString()}
                          </td>
                          <td className="py-3 text-right">
                            <div className="inline-flex flex-wrap justify-end gap-1.5">
                              {(p.is_stuck || p.status === "failed") && (
                                <button
                                  type="button"
                                  disabled={
                                    busyId === `retry-${p.id}` ||
                                    !p.has_source_video
                                  }
                                  onClick={() => void handleRetryProject(p)}
                                  className="rounded-full bg-[#111111] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#222222] disabled:opacity-50 dark:bg-white dark:text-[#111111]"
                                >
                                  Retry
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => setManualProjectId(p.id)}
                                className="rounded-full border border-surface-border bg-surface-card px-2.5 py-1 text-[11px] font-medium text-text-main hover:border-[#f2503f]"
                              >
                                Prefill
                              </button>
                              <button
                                type="button"
                                disabled={busyId === p.id}
                                onClick={() =>
                                  openRemovalModal({
                                    projectId: p.id,
                                    title: p.title,
                                    ownerEmail: p.owner_email,
                                    clipCount: p.clip_count,
                                    hasSource: p.has_source_video,
                                    hasProxy: p.has_proxy_video,
                                    hasAudio: p.has_audio_track,
                                    defaultReason: "Removed by admin",
                                    defaultCountStrike: false,
                                  })
                                }
                                className="rounded-full border border-red-200 bg-red-50 px-2.5 py-1 text-[11px] font-medium text-red-700 hover:bg-red-100 disabled:opacity-50 dark:border-red-500/40 dark:bg-red-950/40 dark:text-red-200"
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

            {/* Founder Inbox */}
            <section className="rounded-[28px] border border-surface-border bg-surface-card p-6 shadow-sm">
              <div>
                <h2 className="text-lg font-semibold">
                  Founder Inbox ({founderMessages.length})
                </h2>
                <p className="text-xs text-text-muted">
                  Direct messages sent from the landing page and studio modal.
                </p>
              </div>
              {founderMessages.length === 0 ? (
                <p className="py-8 text-center text-xs text-text-muted">
                  No messages yet.
                </p>
              ) : (
                <div className="mt-4 space-y-3">
                  {founderMessages.map((m) => {
                    const statusClass =
                      m.status === "unread"
                        ? "bg-[#f2503f]/15 text-[#f2503f]"
                        : m.status === "replied"
                          ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200"
                          : "bg-surface-raised text-text-muted";
                    const replySubject = encodeURIComponent(
                      m.subject
                        ? `Re: ${m.subject}`
                        : "Re: Your message to ClipStack",
                    );
                    return (
                      <article
                        key={m.id}
                        className="rounded-2xl border border-surface-border bg-surface-raised/60 p-4"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="space-y-0.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className={`rounded-full px-2.5 py-0.5 font-mono-tech text-[10px] font-bold uppercase ${statusClass}`}
                              >
                                {m.status}
                              </span>
                              <span className="text-sm font-semibold text-text-main">
                                {m.sender_name}
                              </span>
                              <a
                                href={`mailto:${m.sender_email}?subject=${replySubject}`}
                                className="text-xs text-text-muted underline underline-offset-2 hover:text-[#f2503f]"
                              >
                                {m.sender_email}
                              </a>
                              {m.thumb && (
                                <span
                                  className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                                    m.thumb === "up"
                                      ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                                      : "bg-red-500/15 text-red-700 dark:text-red-300"
                                  }`}
                                >
                                  {m.thumb === "up" ? "👍 Thumbs up" : "👎 Thumbs down"}
                                </span>
                              )}
                              {typeof m.star_rating === "number" && (
                                <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                                  {"★".repeat(m.star_rating)}
                                  {"☆".repeat(Math.max(0, 5 - m.star_rating))}{" "}
                                  {m.star_rating}/5
                                </span>
                              )}
                              {m.clip_id && (
                                <span className="font-mono-tech rounded-full border border-surface-border bg-surface-card px-2 py-0.5 text-[10px] text-text-muted">
                                  clip: {m.clip_id.slice(0, 8)}
                                </span>
                              )}
                              {m.public_consent ? (
                                <span
                                  className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                                    m.public_approved
                                      ? "bg-emerald-500/20 text-emerald-700 dark:text-emerald-300"
                                      : "bg-sky-500/15 text-sky-700 dark:text-sky-300"
                                  }`}
                                >
                                  {m.public_approved
                                    ? "Public: Approved"
                                    : "Public consent given"}
                                </span>
                              ) : (
                                m.feedback_kind &&
                                m.feedback_kind !== "contact" && (
                                  <span className="rounded-full bg-surface-card px-2 py-0.5 text-[10px] text-text-muted">
                                    Private only
                                  </span>
                                )
                              )}
                            </div>
                            {m.subject && (
                              <p className="text-xs font-medium text-text-main">
                                Subject: {m.subject}
                              </p>
                            )}
                          </div>
                          <div className="text-right text-[11px] text-text-muted">
                            <p>{new Date(m.created_at).toLocaleString()}</p>
                          </div>
                        </div>
                        <p className="mt-3 whitespace-pre-wrap text-sm leading-relaxed text-text-main">
                          {m.message}
                        </p>
                        <div className="mt-3 flex flex-wrap items-center justify-end gap-1.5">
                          <a
                            href={`mailto:${m.sender_email}?subject=${replySubject}`}
                            className="rounded-full bg-[#111111] px-3 py-1 text-[11px] font-semibold text-white dark:bg-white dark:text-[#111111]"
                          >
                            Reply via Email
                          </a>
                          {m.public_consent && (
                            <button
                              type="button"
                              disabled={busyId === m.id}
                              onClick={() =>
                                void handleUpdateMessageStatus(m.id, {
                                  publicApproved: !m.public_approved,
                                })
                              }
                              className={`rounded-full border px-3 py-1 text-[11px] font-medium ${
                                m.public_approved
                                  ? "border-amber-300 bg-surface-card text-amber-700 dark:border-amber-500/40 dark:text-amber-300"
                                  : "border-sky-300 bg-surface-card text-sky-700 dark:border-sky-500/40 dark:text-sky-300"
                              }`}
                            >
                              {m.public_approved
                                ? "Revoke Public"
                                : "Approve for Public"}
                            </button>
                          )}
                          {m.status === "unread" && (
                            <button
                              type="button"
                              disabled={busyId === m.id}
                              onClick={() =>
                                void handleUpdateMessageStatus(m.id, {
                                  status: "read",
                                })
                              }
                              className="rounded-full border border-surface-border bg-surface-card px-3 py-1 text-[11px] font-medium text-text-main"
                            >
                              Mark Read
                            </button>
                          )}
                          {m.status !== "replied" && (
                            <button
                              type="button"
                              disabled={busyId === m.id}
                              onClick={() =>
                                void handleUpdateMessageStatus(m.id, {
                                  status: "replied",
                                })
                              }
                              className="rounded-full border border-emerald-300 bg-surface-card px-3 py-1 text-[11px] font-medium text-emerald-700 dark:border-emerald-500/40 dark:text-emerald-300"
                            >
                              Mark Replied
                            </button>
                          )}
                          {m.status !== "archived" && (
                            <button
                              type="button"
                              disabled={busyId === m.id}
                              onClick={() =>
                                void handleUpdateMessageStatus(m.id, {
                                  status: "archived",
                                })
                              }
                              className="rounded-full border border-surface-border bg-surface-card px-3 py-1 text-[11px] font-medium text-text-muted"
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

            {/* Content Reports Table */}
            <section className="rounded-[28px] border border-surface-border bg-surface-card p-6 shadow-sm">
              <h2 className="text-lg font-semibold">
                Content Reports ({reports.length})
              </h2>
              <div className="mt-4 overflow-x-auto">
                <table className="w-full min-w-[820px] border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-surface-border font-mono-tech text-[10px] uppercase tracking-wider text-text-muted">
                      <th className="py-2.5 pr-4">Status</th>
                      <th className="py-2.5 pr-4">Reporter</th>
                      <th className="py-2.5 pr-4">Reference / Project</th>
                      <th className="py-2.5 pr-4">Rights Claim</th>
                      <th className="py-2.5 pr-4">Submitted</th>
                      <th className="py-2.5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-surface-border">
                    {reports.length === 0 ? (
                      <tr>
                        <td
                          colSpan={6}
                          className="py-6 text-center text-text-muted"
                        >
                          No rights reports submitted yet.
                        </td>
                      </tr>
                    ) : (
                      reports.map((r) => (
                        <tr
                          key={r.id}
                          className="hover:bg-surface-raised/60"
                        >
                          <td className="py-3 pr-4">
                            <span
                              className={`rounded-full px-2.5 py-0.5 text-[10px] font-bold uppercase ${
                                r.status === "open"
                                  ? "bg-[#f2503f] text-white"
                                  : r.status === "valid_removed"
                                    ? "bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200"
                                    : "bg-surface-raised text-text-muted"
                              }`}
                            >
                              {r.status}
                            </span>
                          </td>
                          <td className="py-3 pr-4">
                            <p className="font-medium text-text-main">
                              {r.reporter_name}
                            </p>
                            <p className="text-[11px] text-text-muted">
                              {r.reporter_email}
                            </p>
                          </td>
                          <td className="py-3 pr-4">
                            <p className="max-w-[220px] truncate font-mono text-[11px] text-text-main">
                              {r.content_reference}
                            </p>
                            {(r.project_title || r.reported_user_email) && (
                              <p className="text-[11px] text-text-muted">
                                {r.project_title || "Matched"}
                                {r.reported_user_email &&
                                  ` • ${r.reported_user_email}`}
                              </p>
                            )}
                          </td>
                          <td className="max-w-[280px] py-3 pr-4 text-text-main">
                            {r.rights_claim}
                          </td>
                          <td className="py-3 pr-4 text-text-muted">
                            {new Date(r.created_at).toLocaleDateString()}
                          </td>
                          <td className="py-3 text-right">
                            <div className="inline-flex flex-wrap justify-end gap-1.5">
                              {r.project_id && (
                                <button
                                  type="button"
                                  disabled={busyId === r.id}
                                  onClick={() =>
                                    openRemovalModal({
                                      projectId: r.project_id!,
                                      title: r.project_title || r.project_id!,
                                      ownerEmail: r.reported_user_email,
                                      clipCount: r.project_clip_count,
                                      reportId: r.id,
                                      defaultReason: "",
                                      defaultCountStrike: false,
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
                                    onClick={() => {
                                      setPendingStrikeReport(r);
                                      setStrikeReason("");
                                      setStrikeError(null);
                                    }}
                                    className="rounded-full border border-red-300 bg-surface-card px-2.5 py-1 text-[11px] font-medium text-red-700 dark:border-red-500/40 dark:text-red-300"
                                  >
                                    Strike
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busyId === r.id}
                                    onClick={() =>
                                      void handleDismissReport(r.id)
                                    }
                                    className="rounded-full border border-surface-border bg-surface-card px-2.5 py-1 text-[11px] font-medium text-text-muted"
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

            {/* Repeat-Infringer Policy Queue */}
            <section className="rounded-[28px] border border-surface-border bg-surface-card p-6 shadow-sm">
              <h2 className="text-lg font-semibold">
                Repeat-Infringer Policy Queue (Threshold: {threshold} valid
                reports)
              </h2>
              <div className="mt-4 overflow-x-auto">
                <table className="w-full min-w-[680px] border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-surface-border font-mono-tech text-[10px] uppercase tracking-wider text-text-muted">
                      <th className="py-2.5 pr-4">Email</th>
                      <th className="py-2.5 pr-4">Plan</th>
                      <th className="py-2.5 pr-4">Valid Strikes</th>
                      <th className="py-2.5 pr-4">Flagged At</th>
                      <th className="py-2.5 pr-4">Status</th>
                      <th className="py-2.5 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-surface-border">
                    {flaggedUsers.length === 0 ? (
                      <tr>
                        <td
                          colSpan={6}
                          className="py-6 text-center text-text-muted"
                        >
                          No accounts have valid infringement strikes.
                        </td>
                      </tr>
                    ) : (
                      flaggedUsers.map((u) => (
                        <tr key={u.id}>
                          <td className="py-3 pr-4 font-semibold text-text-main">
                            {u.email}
                          </td>
                          <td className="py-3 pr-4 uppercase text-text-muted">
                            {u.plan_tier}
                          </td>
                          <td className="py-3 pr-4 font-mono-tech font-bold">
                            {u.valid_infringement_count}
                          </td>
                          <td className="py-3 pr-4 text-text-muted">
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
                              <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[10px] font-bold uppercase text-amber-900 dark:bg-amber-900/40 dark:text-amber-200">
                                Repeat Infringer
                              </span>
                            ) : (
                              <span className="rounded-full bg-surface-raised px-2.5 py-0.5 text-[10px] font-bold uppercase text-text-main">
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
                              className="rounded-full bg-[#111111] px-3.5 py-1 text-[11px] font-semibold text-white dark:bg-white dark:text-[#111111]"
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

            {/* Admin Audit Log */}
            <section className="rounded-[28px] border border-surface-border bg-surface-card p-6 shadow-sm">
              <h2 className="text-lg font-semibold">
                Admin Audit Log ({auditLogs.length})
              </h2>
              <p className="text-xs text-text-muted">
                Record of deletions, auto-cleanups, safe retries, strikes, and
                account suspensions.
              </p>
              <div className="mt-4 overflow-x-auto">
                <table className="w-full min-w-[720px] border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-surface-border font-mono-tech text-[10px] uppercase tracking-wider text-text-muted">
                      <th className="py-2 pr-4">When</th>
                      <th className="py-2 pr-4">Action</th>
                      <th className="py-2 pr-4">Admin</th>
                      <th className="py-2 pr-4">Target</th>
                      <th className="py-2">Reason / Details</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-surface-border">
                    {auditLogs.length === 0 ? (
                      <tr>
                        <td
                          colSpan={5}
                          className="py-6 text-center text-text-muted"
                        >
                          No admin actions recorded yet.
                        </td>
                      </tr>
                    ) : (
                      auditLogs.map((log) => (
                        <tr key={log.id}>
                          <td className="py-2.5 pr-4 whitespace-nowrap text-text-muted">
                            {new Date(log.created_at).toLocaleString()}
                          </td>
                          <td className="py-2.5 pr-4">
                            <span className="rounded-full bg-surface-raised px-2 py-0.5 font-mono-tech text-[10px] font-bold uppercase text-text-main">
                              {log.action}
                            </span>
                          </td>
                          <td className="py-2.5 pr-4 text-text-muted">
                            {log.admin_email}
                          </td>
                          <td className="py-2.5 pr-4 font-medium text-text-main">
                            {log.target_label || log.target_id || "—"}
                          </td>
                          <td className="py-2.5 text-text-muted">
                            {log.reason || "—"}
                            {log.action === "project_remove" &&
                              log.metadata && (
                                <span className="ml-2 font-mono text-[10px]">
                                  ({String(log.metadata.deletedObjects ?? 0)}{" "}
                                  files,{" "}
                                  {String(log.metadata.deletedClips ?? 0)}{" "}
                                  clips)
                                </span>
                              )}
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

      {/* Confirm Project Removal Modal */}
      {pendingRemoval && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
          <div className="w-full max-w-lg rounded-[28px] border border-surface-border bg-surface-card p-6 shadow-2xl">
            <h3 className="text-lg font-semibold text-text-main">
              Confirm Permanent Removal
            </h3>
            <p className="mt-1 text-xs text-text-muted">
              This cannot be undone and will be recorded in the Admin Audit Log.
            </p>
            <div className="mt-4 rounded-2xl border border-red-200 bg-red-50/70 p-4 text-xs text-red-950 dark:border-red-500/40 dark:bg-red-950/35 dark:text-red-100">
              <p className="font-semibold">
                {pendingRemoval.title}{" "}
                <span className="font-mono font-normal opacity-75">
                  ({pendingRemoval.projectId})
                </span>
              </p>
              {pendingRemoval.ownerEmail && (
                <p className="mt-0.5 opacity-80">
                  Owner: {pendingRemoval.ownerEmail}
                </p>
              )}
              <ul className="mt-2 list-disc space-y-1 pl-4">
                {pendingRemoval.hasSource !== false && (
                  <li>Original source video file in R2/S3</li>
                )}
                {pendingRemoval.hasProxy !== false && (
                  <li>480p proxy video &amp; extracted audio track</li>
                )}
                <li>Transcript, face-tracking &amp; edit timeline JSON files</li>
                <li>
                  {typeof pendingRemoval.clipCount === "number"
                    ? `${pendingRemoval.clipCount} clip record(s)`
                    : "All clip records"}{" "}
                  plus exported MP4 &amp; SRT files
                </li>
                <li>All generated social packaging assets</li>
              </ul>
            </div>

            <label className="mt-4 flex items-center gap-2 text-xs font-medium text-text-main">
              <input
                type="checkbox"
                checked={modalCountStrike}
                onChange={(e) => {
                  setModalCountStrike(e.target.checked);
                  setModalError(null);
                }}
                className="h-4 w-4 accent-[#f2503f]"
              />
              Count strike against project owner
            </label>

            <div className="mt-3">
              <label className="block text-[11px] font-medium text-text-muted">
                Reason {modalCountStrike ? "(required for strike)" : "(optional)"}
              </label>
              <input
                type="text"
                value={modalReason}
                onChange={(e) => {
                  setModalReason(e.target.value);
                  setModalError(null);
                }}
                placeholder="e.g. Verified DMCA notice #1234"
                className="mt-1 w-full rounded-xl border border-surface-border bg-surface-raised px-3.5 py-2 text-xs text-text-main"
              />
            </div>

            {modalError && (
              <p className="mt-2 text-xs text-red-600 dark:text-red-300">
                {modalError}
              </p>
            )}

            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingRemoval(null)}
                className="rounded-full border border-surface-border bg-surface-card px-4 py-2 text-xs font-medium text-text-main"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busyId !== null}
                onClick={() => void confirmRemoveProject()}
                className="rounded-full bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50"
              >
                {busyId !== null ? "Removing..." : "Delete Permanently"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Auto-Cleanup Modal */}
      {showCleanupConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
          <div className="w-full max-w-lg rounded-[28px] border border-surface-border bg-surface-card p-6 shadow-2xl">
            <h3 className="text-lg font-semibold text-text-main">
              Confirm Free-Tier Auto-Cleanup
            </h3>
            <p className="mt-1 text-xs text-text-muted">
              Deletes Free-only projects older than{" "}
              <strong>
                {cleanupPreview?.retentionDays ?? stats?.freeRetentionDays ?? 30}{" "}
                days
              </strong>{" "}
              (source videos, proxies, audio, transcripts, clips, and exports).
            </p>
            <div className="mt-4 rounded-2xl border border-surface-border bg-surface-raised p-4 text-xs text-text-main">
              <p>
                <strong>Eligible projects right now:</strong>{" "}
                {cleanupPreview?.eligibleProjectsCount ?? 0} project(s) /{" "}
                {cleanupPreview?.eligibleClipsCount ?? 0} clip(s)
              </p>
              {(cleanupPreview?.sampleTitles ?? []).length > 0 && (
                <ul className="mt-2 list-disc space-y-1 pl-4 text-text-muted">
                  {cleanupPreview!.sampleTitles.map((t) => (
                    <li key={t}>{t}</li>
                  ))}
                </ul>
              )}
              <p className="mt-2 text-[11px] text-emerald-700 dark:text-emerald-300">
                Paid, downgraded, lapsed, legacy-paid, and admin accounts are
                protected and will NOT be deleted.
              </p>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowCleanupConfirm(false)}
                className="rounded-full border border-surface-border bg-surface-card px-4 py-2 text-xs font-medium text-text-main"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={runningCleanup}
                onClick={() => void confirmRunFreeCleanup()}
                className="rounded-full bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50"
              >
                {runningCleanup ? "Queuing..." : "Queue Cleanup"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Report Strike Modal */}
      {pendingStrikeReport && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-[28px] border border-surface-border bg-surface-card p-6 shadow-2xl">
            <h3 className="text-lg font-semibold text-text-main">
              Issue Strike
            </h3>
            <p className="mt-1 text-xs text-text-muted">
              Record a valid infringement strike for{" "}
              <strong>
                {pendingStrikeReport.reported_user_email ||
                  pendingStrikeReport.content_reference}
              </strong>
              . A reason is required.
            </p>
            <input
              type="text"
              value={strikeReason}
              onChange={(e) => {
                setStrikeReason(e.target.value);
                setStrikeError(null);
              }}
              placeholder="Reason for issuing strike *"
              className="mt-4 w-full rounded-xl border border-surface-border bg-surface-raised px-3.5 py-2 text-xs text-text-main"
            />
            {strikeError && (
              <p className="mt-2 text-xs text-red-600 dark:text-red-300">
                {strikeError}
              </p>
            )}
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingStrikeReport(null)}
                className="rounded-full border border-surface-border bg-surface-card px-4 py-2 text-xs font-medium text-text-main"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busyId !== null}
                onClick={() => void confirmStrikeReport()}
                className="rounded-full bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50"
              >
                Confirm Strike
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

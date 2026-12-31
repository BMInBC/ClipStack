"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Icon } from "@iconify/react";
import {
  EXTRA_SEAT_CONFIG,
  formatMemberCapSummary,
  PLAN_CONFIG,
  type PlanTier,
} from "@clipstack/shared";
import { StudioNav } from "@/components/StudioNav";
import { useAuth, type RemovedTeamNoticeClient } from "@/components/AuthProvider";
import { formatTeamInviteMessage } from "@/lib/team-invites";

interface TeamMemberRow {
  id: string;
  user_id: string;
  email: string;
  role: "owner" | "editor" | "viewer";
  monthly_credit_cap: number | null;
  used_credits_this_month: number;
  remaining_cap?: number | null;
  available_credits?: number;
  limited_by_pool?: boolean;
}

interface TeamInviteRow {
  id: string;
  email: string;
  role: string;
  token: string;
  status: string;
  created_at: string;
}

interface IncomingInviteRow {
  id: string;
  team_id: string;
  team_name: string;
  role: string;
  token: string;
}

interface TeamApiResponse {
  planSummary: {
    planTier: PlanTier;
    extraSeats: number;
    seatCap: number;
    monthlyCreditsTotal: number;
    usedCreditsThisMonth: number;
    remainingCredits: number;
    periodKey: string;
    memberMonthlyCap?: number | null;
    memberUsedThisMonth?: number;
    memberAvailableCredits?: number;
    memberLimitedByPool?: boolean;
    team: {
      id: string;
      name: string;
      owner_user_id: string;
      role: "owner" | "editor" | "viewer";
    } | null;
  };
  teamWorkspaceAllowed: boolean;
  members: TeamMemberRow[];
  invites: TeamInviteRow[];
  incomingInvites: IncomingInviteRow[];
  usageBreakdown?: {
    periodKey: string;
    ownerPersonalUsedThisMonth: number;
    teamUsedThisMonth: number;
    poolUsedThisMonth: number;
    poolTotal: number;
    poolRemaining: number;
  } | null;
  removedTeamNotice?: RemovedTeamNoticeClient | null;
}

export default function TeamPage() {
  const router = useRouter();
  const { refreshSession, profile, reportRemovedTeamNotice } = useAuth();
  const [data, setData] = useState<TeamApiResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const [teamName, setTeamName] = useState("");
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"editor" | "viewer">("editor");
  const [busy, setBusy] = useState(false);
  const [resendingInviteId, setResendingInviteId] = useState<string | null>(null);
  const [copiedInviteKey, setCopiedInviteKey] = useState<string | null>(null);
  const [urlInviteToken, setUrlInviteToken] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const sp = new URLSearchParams(window.location.search);
    const tok = sp.get("invite")?.trim();
    if (tok) {
      setUrlInviteToken(tok);
      // Keep legacy /team?invite=<token> links working by routing to the dedicated invite page.
      router.replace(`/invite/${encodeURIComponent(tok)}`);
    }
  }, [router]);

  const loadTeam = useCallback(async () => {
    try {
      const res = await fetch("/api/team", { cache: "no-store" });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(err.error || "Failed to load team workspace");
      }
      const payload = (await res.json()) as TeamApiResponse;
      setData(payload);
      if (payload.removedTeamNotice) {
        reportRemovedTeamNotice(payload.removedTeamNotice);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to load team");
    } finally {
      setLoading(false);
    }
  }, [reportRemovedTeamNotice]);

  useEffect(() => {
    void loadTeam();
  }, [loadTeam]);

  const handleCreateTeam = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!teamName.trim() || busy) return;
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await fetch("/api/team", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: teamName.trim() }),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error || "Failed to create team");
      setTeamName("");
      setStatusMsg("Team workspace created.");
      await Promise.all([loadTeam(), refreshSession()]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to create team");
    } finally {
      setBusy(false);
    }
  };

  const handleInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteEmail.trim() || busy) return;
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const targetEmail = inviteEmail.trim();
      const res = await fetch("/api/team/invites", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: targetEmail, role: inviteRole }),
      });
      const json = (await res.json()) as {
        error?: string;
        emailSent?: boolean;
        emailError?: string | null;
      };
      if (!res.ok) throw new Error(json.error || "Failed to create invite");
      setInviteEmail("");
      if (json.emailSent) {
        setStatusMsg(`Invite sent to ${targetEmail}.`);
      } else {
        setErrorMsg(
          json.emailError ||
            "Invite was saved, but the email could not be sent. Use Copy invite to share it manually.",
        );
      }
      await Promise.all([loadTeam(), refreshSession()]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to invite member");
    } finally {
      setBusy(false);
    }
  };

  const handleResendInvite = async (inv: TeamInviteRow) => {
    if (resendingInviteId || busy) return;
    setResendingInviteId(inv.id);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await fetch(`/api/team/invites/${inv.id}/resend`, {
        method: "POST",
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        emailSent?: boolean;
      };
      if (!res.ok || !json.emailSent) {
        throw new Error(json.error || "Failed to resend invite email");
      }
      setStatusMsg(`Invite sent to ${inv.email}.`);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to resend invite email",
      );
    } finally {
      setResendingInviteId(null);
    }
  };

  const handleCopyInvite = async (
    inv: TeamInviteRow,
    mode: "message" | "link",
  ) => {
    if (typeof window === "undefined") return;
    const url = `${window.location.origin}/invite/${encodeURIComponent(inv.token)}`;
    const teamLabel = data?.planSummary.team?.name || "our team";
    const textToCopy =
      mode === "link"
        ? url
        : formatTeamInviteMessage({
            teamName: teamLabel,
            inviteUrl: url,
            invitedEmail: inv.email,
            role: inv.role,
          });
    const key = `${inv.id}:${mode}`;
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopiedInviteKey(key);
      setStatusMsg(
        mode === "link"
          ? `Invite link copied for ${inv.email}.`
          : `Invite message copied for ${inv.email}.`,
      );
      setTimeout(() => {
        setCopiedInviteKey((curr) => (curr === key ? null : curr));
      }, 2500);
    } catch {
      setErrorMsg(`Could not access clipboard. Copy this link: ${url}`);
    }
  };

  const handleAcceptInvite = async (token: string) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/team/invites/accept", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error || "Failed to accept invite");
      setUrlInviteToken(null);
      if (typeof window !== "undefined") {
        const url = new URL(window.location.href);
        url.searchParams.delete("invite");
        window.history.replaceState({}, "", url.pathname + url.search);
      }
      setStatusMsg("Joined team workspace.");
      await Promise.all([loadTeam(), refreshSession()]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Accept failed");
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeInvite = async (inviteId: string) => {
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await fetch(`/api/team/invites/${inviteId}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(json.error || "Failed to revoke invite");
      }
      setData((prev) =>
        prev
          ? {
              ...prev,
              invites: prev.invites.filter((inv) => inv.id !== inviteId),
            }
          : prev,
      );
      setStatusMsg("Invite revoked. Seat freed.");
      await Promise.all([loadTeam(), refreshSession()]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to revoke invite");
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateMember = async (
    memberId: string,
    patch: { role?: string; monthly_credit_cap?: number | null },
  ) => {
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/team/members/${memberId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error || "Failed to update member");
      await Promise.all([loadTeam(), refreshSession()]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Update failed");
    }
  };

  const handleRemoveMember = async (memberId: string) => {
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/team/members/${memberId}`, {
        method: "DELETE",
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error || "Failed to remove member");
      await Promise.all([loadTeam(), refreshSession()]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Remove failed");
    }
  };

  const summary = data?.planSummary;
  const planCfg = summary ? PLAN_CONFIG[summary.planTier] : PLAN_CONFIG.free;
  const team = summary?.team ?? null;
  const isOwner = team?.role === "owner";
  const memberCount = data?.members.length ?? 0;
  const pendingCount = data?.invites.length ?? 0;
  const seatsUsed = memberCount + pendingCount;
  const seatCap = summary?.seatCap ?? planCfg.baseSeats;

  return (
    <div className="relative min-h-screen bg-[#ececea] text-[#111111]">
      <div className="relative z-10 flex min-h-screen flex-col">
        <StudioNav />

        <main className="mx-auto w-full max-w-[1320px] flex-1 px-4 py-8 sm:px-6 lg:px-8">
          <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
            <div>
              <span className="font-script text-[18px]">
                ( team workspace )
              </span>
              <h1 className="mt-0.5 text-3xl font-medium tracking-[-0.03em] text-[#111111] sm:text-4xl">
                {team ? team.name : "Shared Projects, Seats & Credit Pool"}
              </h1>
              <p className="mt-1 text-sm text-[#6f6f6d]">
                Plan:{" "}
                <strong className="font-semibold text-[#f2503f]">
                  {planCfg.label}
                </strong>{" "}
                •{" "}
                {summary
                  ? `${summary.remainingCredits} of ${summary.monthlyCreditsTotal} credits left ${summary.periodKey.startsWith("sub_") ? "this billing period" : `this month (${summary.periodKey})`}`
                  : ""}
              </p>
            </div>
          </div>

          {errorMsg && (
            <div className="mb-5 rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
              {errorMsg}
            </div>
          )}
          {statusMsg && (
            <div className="mb-5 rounded-2xl border border-[#f2503f]/25 bg-white px-4 py-3 text-sm font-medium text-[#111111]">
              {statusMsg}
            </div>
          )}

          {loading ? (
            <div className="glass-card-subtle h-72 animate-pulse rounded-[28px]" />
          ) : (
            <div className="space-y-6">
              {urlInviteToken && (
                <div className="glass-card rounded-[28px] border border-[#f2503f]/40 p-6">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h2 className="text-base font-medium text-[#111111]">
                        You&apos;ve been invited to join a team workspace
                      </h2>
                      <p className="mt-0.5 text-xs text-[#6f6f6d]">
                        Click Accept Invite below to join using your signed-in account.
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleAcceptInvite(urlInviteToken)}
                      className="btn-coral rounded-full px-5 py-2 text-xs font-semibold disabled:opacity-50"
                    >
                      {busy ? "Joining..." : "Accept Invite"}
                    </button>
                  </div>
                </div>
              )}
              {data && data.incomingInvites.length > 0 && (
                <div className="glass-card rounded-[28px] p-6">
                  <h2 className="text-base font-medium text-[#111111]">
                    Pending Invitations For You
                  </h2>
                  <div className="mt-3 space-y-2">
                    {data.incomingInvites.map((inv) => (
                      <div
                        key={inv.id}
                        className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-black/10 bg-[#ececea]/60 px-4 py-3"
                      >
                        <div className="text-sm">
                          <span className="font-semibold text-[#111111]">
                            {inv.team_name}
                          </span>{" "}
                          <span className="text-[#6f6f6d]">
                            (role: {inv.role})
                          </span>
                        </div>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleAcceptInvite(inv.token)}
                          className="btn-dark rounded-full px-4 py-1.5 text-xs font-medium"
                        >
                          Accept Invite
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {!team ? (
                <div className="glass-card rounded-[28px] p-6 sm:p-8">
                  {!data?.teamWorkspaceAllowed ? (
                    <div className="flex items-start gap-3">
                      <Icon
                        icon="solar:lock-keyhole-linear"
                        className="mt-0.5 h-6 w-6 text-[#f2503f]"
                      />
                      <div>
                        <h2 className="text-lg font-medium text-[#111111]">
                          Team Workspace Locked on Free Plan
                        </h2>
                        <p className="mt-1 text-sm text-[#6f6f6d]">
                          Starter ({PLAN_CONFIG.starter.baseSeats} seats,{" "}
                          {PLAN_CONFIG.starter.monthlyCredits} credits/month) and
                          Pro ({PLAN_CONFIG.pro.baseSeats} seats,{" "}
                          {PLAN_CONFIG.pro.monthlyCredits} credits/month) unlock
                          shared team projects, member roles, invites, and a
                          single shared credit pool.
                        </p>
                      </div>
                    </div>
                  ) : (
                    <form onSubmit={handleCreateTeam} className="max-w-md space-y-4">
                      <h2 className="text-lg font-medium text-[#111111]">
                        Create Your Team Workspace
                      </h2>
                      <p className="text-xs text-[#6f6f6d]">
                        Your {planCfg.label} plan includes up to{" "}
                        {summary?.seatCap} seat(s) and a shared{" "}
                        {summary?.monthlyCreditsTotal} credit monthly pool.
                      </p>
                      <input
                        type="text"
                        required
                        minLength={2}
                        maxLength={80}
                        value={teamName}
                        onChange={(e) => setTeamName(e.target.value)}
                        placeholder="e.g. Acme Studio"
                        className="w-full rounded-xl border border-black/10 bg-[#ececea]/60 px-4 py-2.5 text-sm text-[#111111] focus:border-[#f2503f] focus:bg-white focus:outline-none"
                      />
                      <button
                        type="submit"
                        disabled={busy || !teamName.trim()}
                        className="btn-dark rounded-full px-6 py-2.5 text-sm font-medium disabled:opacity-50"
                      >
                        Create Team
                      </button>
                    </form>
                  )}
                </div>
              ) : (
                <div className="grid gap-6 lg:grid-cols-12">
                  <div className="glass-card rounded-[28px] p-6 lg:col-span-7">
                    <div className="flex items-center justify-between pb-4 hairline-b">
                      <div>
                        <h2 className="text-base font-medium text-[#111111]">
                          Members &amp; Per-Member Caps
                        </h2>
                        <p className="text-xs text-[#6f6f6d]">
                          <span className="font-mono-tech font-bold text-[#111111]">
                            {memberCount} {memberCount === 1 ? "member" : "members"},{" "}
                            {pendingCount} pending ({seatsUsed} of {seatCap} seats)
                          </span>
                          {summary && summary.extraSeats > 0
                            ? ` · ${planCfg.baseSeats} base + ${summary.extraSeats} extra`
                            : ""}
                        </p>
                      </div>
                    </div>

                    {data?.usageBreakdown && (
                      <div className="mt-4 grid gap-2.5 rounded-2xl border border-black/10 bg-[#ececea]/60 p-3.5 sm:grid-cols-3">
                        <div>
                          <p className="font-mono-tech text-[10px] uppercase tracking-wider text-[#6f6f6d]">
                            Owner personal
                          </p>
                          <p className="mt-0.5 text-sm font-semibold text-[#111111]">
                            {data.usageBreakdown.ownerPersonalUsedThisMonth} credits
                          </p>
                        </div>
                        <div>
                          <p className="font-mono-tech text-[10px] uppercase tracking-wider text-[#6f6f6d]">
                            Team projects
                          </p>
                          <p className="mt-0.5 text-sm font-semibold text-[#111111]">
                            {data.usageBreakdown.teamUsedThisMonth} credits
                          </p>
                        </div>
                        <div>
                          <p className="font-mono-tech text-[10px] uppercase tracking-wider text-[#6f6f6d]">
                            Shared pool total
                          </p>
                          <p className="mt-0.5 text-sm font-semibold text-[#111111]">
                            {data.usageBreakdown.poolUsedThisMonth} /{" "}
                            {data.usageBreakdown.poolTotal} credits
                          </p>
                        </div>
                      </div>
                    )}

                    <div className="mt-4 space-y-3">
                      {data?.members.map((m) => {
                        const isSelf = Boolean(profile?.id && m.user_id === profile.id);
                        const hasCap = m.monthly_credit_cap !== null;
                        const capAvailable =
                          typeof m.available_credits === "number"
                            ? m.available_credits
                            : Math.max(
                                0,
                                Math.min(
                                  hasCap
                                    ? Math.max(0, m.monthly_credit_cap! - m.used_credits_this_month)
                                    : summary?.remainingCredits ?? 0,
                                  summary?.remainingCredits ?? 0,
                                ),
                              );
                        return (
                        <div
                          key={m.id}
                          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-black/10 bg-[#ececea]/45 p-3.5"
                        >
                          <div className="min-w-0">
                            <p className="truncate text-sm font-semibold text-[#111111]">
                              {m.email}
                            </p>
                            <p className="text-xs text-[#6f6f6d]">
                              {m.role === "owner" ? (
                                <>
                                  Team usage: {m.used_credits_this_month} credits
                                  {data.usageBreakdown
                                    ? ` · Personal usage: ${data.usageBreakdown.ownerPersonalUsedThisMonth} credits`
                                    : ""}
                                </>
                              ) : hasCap ? (
                                isSelf ? (
                                  <>
                                    {formatMemberCapSummary({
                                      limit: m.monthly_credit_cap!,
                                      used: m.used_credits_this_month,
                                      available: capAvailable,
                                    })}
                                    {m.limited_by_pool ? " (limited by shared pool)" : ""}
                                  </>
                                ) : (
                                  <>
                                    Limit: {m.monthly_credit_cap} · Used:{" "}
                                    {m.used_credits_this_month} · Can use: {capAvailable}
                                    {m.used_credits_this_month > m.monthly_credit_cap!
                                      ? " (over cap — new analysis blocked)"
                                      : ""}
                                  </>
                                )
                              ) : (
                                <>
                                  Used this month: {m.used_credits_this_month} credits (no per-member cap)
                                </>
                              )}
                            </p>
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            {isOwner && m.role !== "owner" ? (
                              <>
                                <select
                                  value={m.role}
                                  onChange={(e) =>
                                    void handleUpdateMember(m.id, {
                                      role: e.target.value,
                                    })
                                  }
                                  className="rounded-lg border border-black/10 bg-white px-2.5 py-1 text-xs"
                                >
                                  <option value="editor">Editor</option>
                                  <option value="viewer">Viewer</option>
                                </select>
                                <input
                                  key={`${m.id}:${m.monthly_credit_cap ?? "none"}`}
                                  type="number"
                                  min={0}
                                  placeholder="Cap"
                                  defaultValue={m.monthly_credit_cap ?? ""}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter") {
                                      (e.target as HTMLInputElement).blur();
                                    }
                                  }}
                                  onBlur={(e) => {
                                    const val = e.target.value.trim();
                                    const nextCap =
                                      val === "" ? null : Number.parseInt(val, 10);
                                    if (
                                      nextCap !== m.monthly_credit_cap &&
                                      (nextCap === null || (Number.isFinite(nextCap) && nextCap >= 0))
                                    ) {
                                      void handleUpdateMember(m.id, {
                                        monthly_credit_cap: nextCap,
                                      });
                                    }
                                  }}
                                  className="w-20 rounded-lg border border-black/10 bg-white px-2 py-1 text-xs"
                                  title="Optional monthly credit cap (blank = shared pool)"
                                />
                                <button
                                  type="button"
                                  onClick={() => void handleRemoveMember(m.id)}
                                  className="rounded-lg border border-red-200 bg-white px-2.5 py-1 text-xs font-medium text-red-600 hover:bg-red-50"
                                >
                                  Remove
                                </button>
                              </>
                            ) : (
                              <span className="font-mono-tech rounded-full bg-[#111111] px-2.5 py-0.5 text-[10px] font-bold uppercase text-white">
                                {m.role}
                              </span>
                            )}
                          </div>
                        </div>
                        );
                      })}
                    </div>
                  </div>

                  <div className="stage-dark rounded-[28px] p-6 lg:col-span-5">
                    <h2 className="text-base font-medium text-white">
                      Invite Teammates
                    </h2>
                    <p className="mt-1 text-xs text-white/65">
                      All team projects draw from one shared monthly credit pool
                      ({summary?.usedCreditsThisMonth} /{" "}
                      {summary?.monthlyCreditsTotal} used).
                    </p>

                    {isOwner ? (
                      <form onSubmit={handleInvite} className="mt-4 space-y-3">
                        <input
                          type="email"
                          required
                          value={inviteEmail}
                          onChange={(e) => setInviteEmail(e.target.value)}
                          placeholder="teammate@company.com"
                          className="w-full rounded-xl border border-white/15 bg-white/10 px-3.5 py-2 text-sm text-white placeholder:text-white/40 focus:border-[#f2503f] focus:outline-none"
                        />
                        <div className="flex items-center gap-2">
                          <select
                            value={inviteRole}
                            onChange={(e) =>
                              setInviteRole(e.target.value as "editor" | "viewer")
                            }
                            className="flex-1 rounded-xl border border-white/15 bg-[#171212] px-3 py-2 text-sm text-white"
                          >
                            <option value="editor">Editor (create, trim, export)</option>
                            <option value="viewer">Viewer (read-only)</option>
                          </select>
                          <button
                            type="submit"
                            disabled={busy || !inviteEmail.trim()}
                            className="btn-coral rounded-full px-5 py-2 text-xs font-semibold disabled:opacity-50"
                          >
                            Invite
                          </button>
                        </div>
                      </form>
                    ) : (
                      <p className="mt-4 text-xs text-white/60">
                        Only the team owner can invite new members.
                      </p>
                    )}

                    {data && data.invites.length > 0 && (
                      <div className="mt-6 space-y-2 border-t border-white/15 pt-4">
                        <p className="font-mono-tech text-[10px] font-bold uppercase tracking-wider text-white/55">
                          Pending Invites
                        </p>
                        {data.invites.map((inv) => (
                          <div
                            key={inv.id}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-white/10 px-3 py-2 text-xs"
                          >
                            <span className="min-w-0 flex-1 truncate text-white">
                              {inv.email} ({inv.role})
                            </span>
                            {isOwner && (
                              <div className="flex shrink-0 items-center gap-2">
                                <button
                                  type="button"
                                  disabled={resendingInviteId === inv.id || busy}
                                  onClick={() => void handleResendInvite(inv)}
                                  className="rounded-full border border-white/20 px-2.5 py-0.5 text-[11px] font-medium text-white transition hover:border-white/50 hover:bg-white/10 disabled:opacity-50"
                                >
                                  {resendingInviteId === inv.id
                                    ? "Sending..."
                                    : "Resend invite"}
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    void handleCopyInvite(inv, "message")
                                  }
                                  className="rounded-full border border-white/20 px-2.5 py-0.5 text-[11px] font-medium text-white transition hover:border-white/50 hover:bg-white/10"
                                >
                                  {copiedInviteKey === `${inv.id}:message`
                                    ? "Copied!"
                                    : "Copy invite"}
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    void handleCopyInvite(inv, "link")
                                  }
                                  className="rounded-full border border-white/15 px-2 py-0.5 text-[11px] font-medium text-white/75 transition hover:border-white/40 hover:text-white"
                                >
                                  {copiedInviteKey === `${inv.id}:link`
                                    ? "Copied!"
                                    : "Link only"}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleRevokeInvite(inv.id)}
                                  className="text-[#f2503f] hover:underline"
                                >
                                  Revoke
                                </button>
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </main>
      </div>
    </div>
  );
}

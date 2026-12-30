"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Icon } from "@iconify/react";
import { LogoMark } from "@/components/LogoMark";
import { useAuth } from "@/components/AuthProvider";

interface InvitePreviewData {
  status:
    | "pending"
    | "wrong_account"
    | "expired"
    | "revoked"
    | "accepted"
    | "not_found";
  teamName?: string;
  inviterEmail?: string | null;
  role?: string;
  roleLabel?: string;
  invitedEmailHint?: string;
  signedInEmail?: string | null;
  emailMatchesSignedInUser?: boolean;
  expiresAt?: string | null;
  error?: string;
}

export function InviteAcceptClient({ token }: { token: string }) {
  const router = useRouter();
  const { loading: authLoading, firebaseUser, signOut, refreshSession } =
    useAuth();

  const [preview, setPreview] = useState<InvitePreviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [accepting, setAccepting] = useState(false);
  const [switchingAccount, setSwitchingAccount] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [acceptedTeamName, setAcceptedTeamName] = useState<string | null>(null);

  const loadPreview = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetch(
        `/api/team/invites/preview?token=${encodeURIComponent(token)}`,
        { cache: "no-store" },
      );
      const data = (await res.json()) as InvitePreviewData;
      if (!res.ok) {
        throw new Error(data.error || "Could not load invite details.");
      }
      setPreview(data);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Could not load invite details.",
      );
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    if (!authLoading) {
      void loadPreview();
    }
  }, [authLoading, firebaseUser?.uid, loadPreview]);

  const handleAccept = async () => {
    if (accepting) return;
    setAccepting(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/team/invites/accept", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const data = (await res.json()) as {
        teamId?: string;
        role?: string;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || "Could not accept invite.");
      }
      setAcceptedTeamName(preview?.teamName || "your team");
      await refreshSession();
      router.replace("/team");
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Could not accept invite.",
      );
      void loadPreview();
    } finally {
      setAccepting(false);
    }
  };

  const loginUrl = `/login?next=${encodeURIComponent(`/invite/${token}`)}`;

  const handleSwitchAccount = async () => {
    setSwitchingAccount(true);
    try {
      await signOut();
      router.push(loginUrl);
    } finally {
      setSwitchingAccount(false);
    }
  };

  const expiryLabel = (() => {
    if (!preview?.expiresAt) return null;
    const d = new Date(preview.expiresAt);
    if (Number.isNaN(d.getTime())) return null;
    return d.toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  })();

  return (
    <div className="min-h-screen bg-[var(--surface-page)] px-4 py-12 text-[var(--text-main)] sm:px-6">
      <div className="mx-auto max-w-lg">
        <div className="mb-8 flex justify-center">
          <Link href="/" aria-label="ClipStack home">
            <LogoMark className="h-8 w-auto" />
          </Link>
        </div>

        <div className="overflow-hidden rounded-[28px] border border-[var(--surface-border)] bg-[var(--surface-card)] shadow-sm">
          <div className="h-1.5 w-full bg-[#f2503f]" />

          <div className="p-6 sm:p-8">
            {loading || authLoading ? (
              <div className="flex flex-col items-center justify-center gap-3 py-10 text-center">
                <span className="h-6 w-6 animate-spin rounded-full border-2 border-[#f2503f] border-t-transparent" />
                <p className="text-sm text-[var(--text-muted)]">
                  Checking invitation...
                </p>
              </div>
            ) : acceptedTeamName ? (
              <div className="space-y-4 text-center py-4">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600">
                  <Icon icon="solar:check-circle-bold" className="h-7 w-7" />
                </div>
                <h1 className="font-geist text-xl font-semibold text-[var(--text-main)]">
                  Welcome to {acceptedTeamName}
                </h1>
                <p className="text-sm text-[var(--text-muted)]">
                  You&apos;ve joined the team workspace. Taking you there now...
                </p>
              </div>
            ) : !preview || preview.status === "not_found" ? (
              <div className="space-y-4 text-center py-4">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-red-500/10 text-red-600">
                  <Icon icon="solar:link-broken-linear" className="h-6 w-6" />
                </div>
                <h1 className="font-geist text-xl font-semibold text-[var(--text-main)]">
                  Invite link not found
                </h1>
                <p className="text-sm text-[var(--text-muted)]">
                  This invite link is invalid or no longer available. Double-check
                  the URL or ask your team owner for a fresh invite.
                </p>
                <div className="pt-2">
                  <Link
                    href="/dashboard"
                    className="btn-dark inline-flex rounded-full px-5 py-2.5 text-sm font-medium"
                  >
                    Go to Dashboard
                  </Link>
                </div>
              </div>
            ) : preview.status === "expired" ? (
              <div className="space-y-4 text-center py-4">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-amber-500/15 text-amber-600">
                  <Icon icon="solar:clock-circle-linear" className="h-6 w-6" />
                </div>
                <h1 className="font-geist text-xl font-semibold text-[var(--text-main)]">
                  This invite has expired
                </h1>
                <p className="text-sm text-[var(--text-muted)]">
                  The invitation to join{" "}
                  <strong className="text-[var(--text-main)]">
                    {preview.teamName}
                  </strong>{" "}
                  has expired. Ask your team owner to resend or create a new
                  invite.
                </p>
                <div className="pt-2">
                  <Link
                    href="/dashboard"
                    className="btn-dark inline-flex rounded-full px-5 py-2.5 text-sm font-medium"
                  >
                    Go to Dashboard
                  </Link>
                </div>
              </div>
            ) : preview.status === "revoked" ? (
              <div className="space-y-4 text-center py-4">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-red-500/10 text-red-600">
                  <Icon icon="solar:forbidden-circle-linear" className="h-6 w-6" />
                </div>
                <h1 className="font-geist text-xl font-semibold text-[var(--text-main)]">
                  This invite was revoked
                </h1>
                <p className="text-sm text-[var(--text-muted)]">
                  The team owner cancelled this invitation to{" "}
                  <strong className="text-[var(--text-main)]">
                    {preview.teamName}
                  </strong>
                  . Contact them if you still need access.
                </p>
                <div className="pt-2">
                  <Link
                    href="/dashboard"
                    className="btn-dark inline-flex rounded-full px-5 py-2.5 text-sm font-medium"
                  >
                    Go to Dashboard
                  </Link>
                </div>
              </div>
            ) : preview.status === "accepted" ? (
              <div className="space-y-4 text-center py-4">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600">
                  <Icon icon="solar:check-circle-linear" className="h-6 w-6" />
                </div>
                <h1 className="font-geist text-xl font-semibold text-[var(--text-main)]">
                  Invite already used
                </h1>
                <p className="text-sm text-[var(--text-muted)]">
                  This invitation to{" "}
                  <strong className="text-[var(--text-main)]">
                    {preview.teamName}
                  </strong>{" "}
                  has already been accepted. Invite links can only be used once.
                </p>
                <div className="pt-2">
                  <Link
                    href="/team"
                    className="btn-coral inline-flex rounded-full px-5 py-2.5 text-sm font-semibold"
                  >
                    Open Team Workspace
                  </Link>
                </div>
              </div>
            ) : (
              <div className="space-y-6">
                <div>
                  <p className="font-mono-tech text-[11px] font-bold uppercase tracking-wider text-[#f2503f]">
                    Team Invitation
                  </p>
                  <h1 className="font-geist mt-1.5 text-2xl font-semibold tracking-tight text-[var(--text-main)]">
                    You&apos;re invited to join {preview.teamName}
                  </h1>
                  <p className="mt-2 text-sm leading-relaxed text-[var(--text-muted)]">
                    Collaborate on AI video clips, edits, and exports in one
                    shared ClipStack workspace.
                  </p>
                </div>

                <div className="space-y-2.5 rounded-2xl border border-[var(--surface-border)] bg-[var(--surface-raised)] p-4 text-sm">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-[var(--text-muted)]">Team</span>
                    <span className="font-semibold text-[var(--text-main)]">
                      {preview.teamName}
                    </span>
                  </div>
                  {preview.inviterEmail && (
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[var(--text-muted)]">Invited by</span>
                      <span className="truncate font-medium text-[var(--text-main)]">
                        {preview.inviterEmail}
                      </span>
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-[var(--text-muted)]">Role</span>
                    <span className="rounded-full bg-[var(--selected-bg)] px-2.5 py-0.5 text-xs font-semibold text-[var(--selected-text)]">
                      {preview.roleLabel || preview.role}
                    </span>
                  </div>
                  {preview.invitedEmailHint && (
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[var(--text-muted)]">
                        Invited email
                      </span>
                      <span className="font-mono-tech text-xs font-medium text-[var(--text-main)]">
                        {preview.invitedEmailHint}
                      </span>
                    </div>
                  )}
                  {expiryLabel && (
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[var(--text-muted)]">Expires</span>
                      <span className="text-xs text-[var(--text-muted)]">
                        {expiryLabel}
                      </span>
                    </div>
                  )}
                </div>

                {errorMsg && (
                  <div className="rounded-xl border border-red-300/60 bg-red-500/10 px-4 py-3 text-xs font-medium text-red-600">
                    {errorMsg}
                  </div>
                )}

                {preview.status === "wrong_account" ? (
                  <div className="space-y-4">
                    <div className="rounded-xl border border-amber-400/50 bg-amber-500/10 px-4 py-3 text-xs leading-relaxed text-[var(--text-main)]">
                      <p className="font-semibold">Wrong account signed in</p>
                      <p className="mt-1 text-[var(--text-muted)]">
                        You&apos;re currently signed in as{" "}
                        <strong className="text-[var(--text-main)]">
                          {preview.signedInEmail}
                        </strong>
                        , but this invite can only be accepted by{" "}
                        <strong className="text-[var(--text-main)]">
                          {preview.invitedEmailHint}
                        </strong>
                        .
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={switchingAccount}
                      onClick={() => void handleSwitchAccount()}
                      className="btn-coral w-full rounded-full px-6 py-3 text-sm font-semibold disabled:opacity-50"
                    >
                      {switchingAccount
                        ? "Signing out..."
                        : "Sign out & switch account"}
                    </button>
                  </div>
                ) : preview.emailMatchesSignedInUser ? (
                  <div className="space-y-3">
                    <button
                      type="button"
                      disabled={accepting}
                      onClick={() => void handleAccept()}
                      className="btn-coral w-full rounded-full px-6 py-3 text-sm font-semibold disabled:opacity-50"
                    >
                      {accepting ? "Joining team..." : "Accept invite"}
                    </button>
                    <p className="text-center text-xs text-[var(--text-muted)]">
                      Signed in as {preview.signedInEmail}
                    </p>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <Link
                      href={loginUrl}
                      className="btn-coral flex w-full items-center justify-center rounded-full px-6 py-3 text-sm font-semibold"
                    >
                      Sign in to accept invite
                    </Link>
                    <p className="text-center text-xs text-[var(--text-muted)]">
                      Sign in with{" "}
                      <strong className="text-[var(--text-main)]">
                        {preview.invitedEmailHint || "the invited email"}
                      </strong>{" "}
                      to join {preview.teamName}.
                    </p>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

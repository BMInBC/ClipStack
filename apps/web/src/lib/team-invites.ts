export const TEAM_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export function computeInviteExpiresAtIso(nowMs = Date.now()): string {
  return new Date(nowMs + TEAM_INVITE_TTL_MS).toISOString();
}

/**
 * Returns true if a pending team invite has passed its `expires_at` timestamp
 * (or, for legacy invites without `expires_at`, is older than 7 days from `created_at`).
 */
export function isTeamInviteExpired(
  invite: { expires_at?: unknown; created_at?: unknown },
  nowMs = Date.now(),
): boolean {
  if (typeof invite.expires_at === "string" && invite.expires_at.trim()) {
    const expMs = Date.parse(invite.expires_at);
    if (Number.isFinite(expMs)) {
      return expMs <= nowMs;
    }
  }
  if (typeof invite.created_at === "string" && invite.created_at.trim()) {
    const createdMs = Date.parse(invite.created_at);
    if (Number.isFinite(createdMs)) {
      return createdMs + TEAM_INVITE_TTL_MS <= nowMs;
    }
  }
  return false;
}

export function formatInviteRoleLabel(role: string | undefined | null): string {
  const clean = (role ?? "").trim().toLowerCase();
  if (clean === "editor") return "Editor";
  if (clean === "viewer") return "Viewer";
  if (clean === "owner") return "Owner";
  return "Member";
}

/**
 * Masks an email address for unauthenticated / wrong-account preview screens
 * (e.g. "fawaz@gmail.com" -> "fa***@gmail.com") so the recipient recognizes
 * which inbox to use without exposing the raw address to third parties.
 */
export function maskEmailForPreview(email: string): string {
  const clean = email.trim().toLowerCase();
  const atIdx = clean.indexOf("@");
  if (atIdx <= 0) return "";
  const local = clean.slice(0, atIdx);
  const domain = clean.slice(atIdx + 1);
  if (!domain) return "";
  const visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

/**
 * Formats the short, professional shareable invite message copied by "Copy invite".
 */
export function formatTeamInviteMessage(params: {
  teamName: string;
  inviteUrl: string;
  invitedEmail: string;
  role?: string;
}): string {
  const team = params.teamName.trim() || "a team";
  const roleLabel = params.role ? formatInviteRoleLabel(params.role) : "";
  const roleClause =
    roleLabel === "Editor"
      ? " as an Editor"
      : roleLabel === "Viewer"
        ? " as a Viewer"
        : "";
  return [
    `You're invited to join ${team} on ClipStack${roleClause}.`,
    "",
    `Accept invite: ${params.inviteUrl}`,
    "",
    `Sign in with ${params.invitedEmail} to join the workspace.`,
  ].join("\n");
}

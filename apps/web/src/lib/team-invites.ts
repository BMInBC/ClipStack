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

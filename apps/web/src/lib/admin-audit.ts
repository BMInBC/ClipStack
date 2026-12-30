import { COLLECTIONS, newId, nowIso } from "@clipstack/shared/firestore";
import { db } from "@/lib/db";

export interface AdminAuditLogEntry {
  action:
    | "project_remove"
    | "free_auto_cleanup_queued"
    | "project_retry"
    | "report_strike"
    | "report_dismissed"
    | "user_suspend"
    | "user_unsuspend";
  adminUserId: string;
  adminEmail: string;
  targetType: "project" | "user" | "report" | "cleanup";
  targetId: string | null;
  targetLabel?: string | null;
  reason?: string | null;
  metadata?: Record<string, unknown>;
}

/**
 * Records an admin moderation or deletion action in `admin_audit_logs`.
 * Never throws so the caller can return the primary operation result cleanly.
 */
export async function writeAdminAuditLog(
  entry: AdminAuditLogEntry,
): Promise<void> {
  try {
    const id = newId();
    await db.collection(COLLECTIONS.adminAuditLogs).doc(id).set({
      id,
      action: entry.action,
      admin_user_id: entry.adminUserId,
      admin_email: entry.adminEmail,
      target_type: entry.targetType,
      target_id: entry.targetId,
      target_label: entry.targetLabel ?? null,
      reason: entry.reason ?? null,
      metadata: entry.metadata ?? {},
      created_at: nowIso(),
    });
  } catch (err) {
    console.error(
      "[admin-audit] Failed to write admin audit log:",
      err instanceof Error ? err.message : err,
    );
  }
}

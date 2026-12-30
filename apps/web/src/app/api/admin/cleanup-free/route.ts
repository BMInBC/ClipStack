import { NextResponse } from "next/server";
import { PLAN_CONFIG } from "@clipstack/shared";
import { writeAdminAuditLog } from "@/lib/admin-audit";
import { requireAdminUser } from "@/lib/auth";
import { addMediaFastJob } from "@/lib/redis";

export async function POST(request: Request) {
  try {
    const auth = await requireAdminUser(request);
    if (auth.response) return auth.response;

    const job = await addMediaFastJob("cleanup_expired_media", {});
    const retentionDays = PLAN_CONFIG.free.mediaRetentionDays ?? 30;

    await writeAdminAuditLog({
      action: "free_auto_cleanup_queued",
      adminUserId: auth.user.id,
      adminEmail: auth.user.email,
      targetType: "cleanup",
      targetId: job.id ? String(job.id) : null,
      targetLabel: `Free retention cleanup (>${retentionDays}d)`,
      reason: "Triggered manually from Admin Console",
      metadata: { retentionDays, jobId: job.id ? String(job.id) : null },
    });

    return NextResponse.json({
      queued: true,
      jobId: job.id,
    });
  } catch (err) {
    console.error("[POST /api/admin/cleanup-free]", err);
    return NextResponse.json(
      { error: "Failed to queue Free-tier history cleanup" },
      { status: 500 },
    );
  }
}

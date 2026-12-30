import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { formatUserFriendlyError } from "@clipstack/shared";
import { nowIso } from "@clipstack/shared/firestore";
import { writeAdminAuditLog } from "@/lib/admin-audit";
import { requireAdminUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import { addMediaFastJob, removeProjectQueueJobs } from "@/lib/redis";

type RestartStep = "ingest" | "transcribe" | "analyze";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAdminUser(request);
    if (auth.response) return auth.response;

    const { id: projectId } = await context.params;
    const [projSnap, transcriptSnap] = await Promise.all([
      db.collection(COLLECTIONS.projects).doc(projectId).get(),
      db.collection(COLLECTIONS.transcripts).doc(projectId).get(),
    ]);

    if (!projSnap.exists) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    const row = (projSnap.data() ?? {}) as Record<string, unknown>;
    const sourceKey =
      typeof row.source_r2_key === "string" ? row.source_r2_key : null;
    if (!sourceKey) {
      return NextResponse.json(
        { error: "Original source video is missing; project cannot be retried." },
        { status: 400 },
      );
    }

    const proxyKey =
      typeof row.proxy_r2_key === "string" ? row.proxy_r2_key : null;
    const audioKey =
      typeof row.audio_r2_key === "string" ? row.audio_r2_key : null;
    const durationSec = Number.parseFloat(String(row.duration_sec ?? "0")) || 0;

    let hasUsableTranscript = transcriptSnap.exists;
    if (hasUsableTranscript && durationSec > 120) {
      const tData = (transcriptSnap.data() ?? {}) as Record<string, unknown>;
      const wordCount = Number(tData.word_count ?? 0) || 0;
      const lastEnd = Number(tData.last_end_sec ?? 0) || 0;
      if (wordCount === 0 || lastEnd < durationSec * 0.6) {
        hasUsableTranscript = false;
      }
    }

    const step: RestartStep =
      proxyKey && audioKey
        ? hasUsableTranscript
          ? "analyze"
          : "transcribe"
        : "ingest";
    const status =
      step === "analyze"
        ? "analyzing"
        : step === "transcribe"
          ? "transcribing"
          : "ingesting";

    // Remove any stale/hung job for this project so old retries cannot race.
    const removedStaleJobs = await removeProjectQueueJobs(projectId, [
      "ingest",
      "transcribe",
      "analyze",
    ]).catch(() => 0);

    const runId = randomUUID();
    const ts = nowIso();
    const patch: Record<string, unknown> = {
      status,
      error_message: null,
      progress_percent: 0,
      progress_label: "Retrying (admin)...",
      pipeline_run_id: runId,
      stage_started_at: ts,
      updated_at: ts,
    };
    if (step === "ingest") {
      patch.proxy_r2_key = null;
      patch.audio_r2_key = null;
    }

    // Never clear `analysis_charged_at` or `analysis_credits_charged` so the
    // worker's transactional credit check guarantees zero double-charging.
    const alreadyCharged = Boolean(row.analysis_charged_at);
    const creditsCharged = Number(row.analysis_credits_charged ?? 0) || 0;

    await db.collection(COLLECTIONS.projects).doc(projectId).update(patch);

    try {
      await addMediaFastJob(
        step,
        { projectId, runId },
        { jobId: `${step}-${projectId}-${runId}` },
      );
    } catch (queueErr) {
      await db
        .collection(COLLECTIONS.projects)
        .doc(projectId)
        .update({
          status: "failed",
          error_message: formatUserFriendlyError(
            `Could not queue processing: ${queueErr instanceof Error ? queueErr.message : "queue unavailable"}`,
            { context: "processing" },
          ).slice(0, 1000),
          progress_percent: null,
          progress_label: null,
          updated_at: nowIso(),
        })
        .catch(() => {});
      throw queueErr;
    }

    await writeAdminAuditLog({
      action: "project_retry",
      adminUserId: auth.user.id,
      adminEmail: auth.user.email,
      targetType: "project",
      targetId: projectId,
      targetLabel: String(row.title ?? projectId),
      reason: `Retried from ${step} (removed ${removedStaleJobs} stale job(s))`,
      metadata: {
        step,
        previousStatus: String(row.status ?? ""),
        removedStaleJobs,
        alreadyCharged,
        creditsCharged,
      },
    });

    return NextResponse.json({
      projectId,
      status,
      step,
      removedStaleJobs,
      alreadyCharged,
      creditsCharged,
    });
  } catch (err) {
    console.error("[POST /api/admin/projects/[id]/retry]", err);
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : "Failed to retry project",
      },
      { status: 500 },
    );
  }
}

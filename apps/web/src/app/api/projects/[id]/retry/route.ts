import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { formatUserFriendlyError } from "@clipstack/shared";
import { nowIso } from "@clipstack/shared/firestore";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import {
  addMediaFastJob,
  getProjectPipelineQueueState,
} from "@/lib/redis";
import {
  requireProjectRole,
  resolveProjectAccess,
} from "@/lib/workspace";

type RestartFrom = "ingest" | "transcribe" | "analyze";

const INITIAL_PROGRESS: Record<RestartFrom, { percent: number; label: string }> = {
  ingest: { percent: 0, label: "Retrying..." },
  transcribe: { percent: 0, label: "Retrying..." },
  analyze: { percent: 0, label: "Retrying..." },
};

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const { id } = await context.params;
    const access = await resolveProjectAccess(auth.user.id, id);
    if (!access) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const roleErr = requireProjectRole(access.role, ["owner", "editor"]);
    if (roleErr) return roleErr;

    const body = (await request.json().catch(() => ({}))) as {
      restartFrom?: unknown;
      force?: unknown;
    };
    const restartFrom: RestartFrom | undefined =
      body.restartFrom === "ingest" ||
      body.restartFrom === "transcribe" ||
      body.restartFrom === "analyze"
        ? body.restartFrom
        : undefined;
    const force = body.force === true;
    const processingStatuses = ["ingesting", "transcribing", "analyzing"];

    const [projSnap, transcriptSnap] = await Promise.all([
      db.collection(COLLECTIONS.projects).doc(id).get(),
      db.collection(COLLECTIONS.transcripts).doc(id).get(),
    ]);
    if (!projSnap.exists) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const row = projSnap.data() as Record<string, unknown>;
    const currentStatus = String(row.status ?? "uploading");
    const sourceKey = typeof row.source_r2_key === "string" ? row.source_r2_key : null;
    const proxyKey = typeof row.proxy_r2_key === "string" ? row.proxy_r2_key : null;
    const audioKey = typeof row.audio_r2_key === "string" ? row.audio_r2_key : null;

    if (!restartFrom && currentStatus !== "failed") {
      return NextResponse.json(
        { error: "Only failed projects can be retried." },
        { status: 409 },
      );
    }
    if (
      restartFrom &&
      currentStatus !== "failed" &&
      currentStatus !== "ready" &&
      !(force && processingStatuses.includes(currentStatus))
    ) {
      return NextResponse.json(
        { error: "This project is already processing." },
        { status: 409 },
      );
    }
    const MAX_FREE_READY_REPROCESSES = 1;
    const readyReprocessCount =
      Number(row.ready_reprocess_count ?? 0) || 0;
    if (
      currentStatus === "ready" &&
      readyReprocessCount >= MAX_FREE_READY_REPROCESSES
    ) {
      return NextResponse.json(
        {
          error:
            "This project has already been reprocessed once for free. Upload a new project to run fresh AI analysis.",
        },
        { status: 429 },
      );
    }
    if (!sourceKey) {
      return NextResponse.json(
        { error: "The original video is missing. Please upload it again." },
        { status: 400 },
      );
    }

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

    let step: RestartFrom = "ingest";
    if (restartFrom === "analyze" && hasUsableTranscript) {
      step = "analyze";
    } else if (
      (restartFrom === "transcribe" || restartFrom === "analyze") &&
      audioKey
    ) {
      step = "transcribe";
    } else if (restartFrom === "ingest") {
      step = "ingest";
    } else if (restartFrom) {
      step =
        proxyKey && audioKey
          ? hasUsableTranscript
            ? "analyze"
            : "transcribe"
          : "ingest";
    } else if (proxyKey && audioKey) {
      step = hasUsableTranscript ? "analyze" : "transcribe";
    }

    const status =
      step === "analyze"
        ? "analyzing"
        : step === "transcribe"
          ? "transcribing"
          : "ingesting";
    const initial = INITIAL_PROGRESS[step];

    const existingQueue = await getProjectPipelineQueueState(id);
    if (existingQueue.state !== "none") {
      return NextResponse.json(
        {
          error:
            existingQueue.state === "active"
              ? "This video is already being processed. Wait for the current run to finish."
              : "This video is already queued for processing. It will start as soon as a worker is free.",
          queueState: existingQueue.state,
        },
        { status: 409 },
      );
    }

    const runId = randomUUID();
    const patch: Record<string, unknown> = {
      status,
      error_message: null,
      progress_percent: initial.percent,
      progress_label: initial.label,
      pipeline_run_id: runId,
      updated_at: nowIso(),
    };
    if (currentStatus === "ready") {
      patch.ready_reprocess_count = readyReprocessCount + 1;
    }
    if (step === "ingest") {
      patch.proxy_r2_key = null;
      patch.audio_r2_key = null;
    }
    await db.collection(COLLECTIONS.projects).doc(id).update(patch);

    try {
      await addMediaFastJob(
        step,
        { projectId: id, runId },
        { jobId: `${step}-${id}-${runId}` },
      );
    } catch (queueErr) {
      await db
        .collection(COLLECTIONS.projects)
        .doc(id)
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

    return NextResponse.json({ projectId: id, status, step });
  } catch (err) {
    console.error("[POST /api/projects/:id/retry]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to retry project" },
      { status: 500 },
    );
  }
}

import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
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

/**
 * Restart a failed project from the last step that didn't finish (reusing the
 * already-uploaded video), reprocess a ready project from a chosen stage, or
 * force-restart a stuck processing project.
 */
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

    const res = await pool.query<{
      status: string;
      duration_sec: string | null;
      source_r2_key: string | null;
      proxy_r2_key: string | null;
      audio_r2_key: string | null;
      has_transcript: boolean;
    }>(
      `SELECT p.status, p.duration_sec, p.source_r2_key, p.proxy_r2_key, p.audio_r2_key,
              EXISTS (SELECT 1 FROM transcripts t WHERE t.project_id = p.id) AS has_transcript
       FROM projects p WHERE p.id = $1`,
      [id],
    );
    const row = res.rows[0];
    if (!row) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    if (!restartFrom && row.status !== "failed") {
      return NextResponse.json(
        { error: "Only failed projects can be retried." },
        { status: 409 },
      );
    }
    if (
      restartFrom &&
      row.status !== "failed" &&
      row.status !== "ready" &&
      !(force && processingStatuses.includes(row.status))
    ) {
      return NextResponse.json(
        { error: "This project is already processing." },
        { status: 409 },
      );
    }
    if (!row.source_r2_key) {
      return NextResponse.json(
        { error: "The original video is missing. Please upload it again." },
        { status: 400 },
      );
    }

    const durationSec = Number.parseFloat(row.duration_sec ?? "0") || 0;
    let hasUsableTranscript = row.has_transcript;
    if (hasUsableTranscript && durationSec > 120) {
      const tr = await pool.query<{ word_count: number; last_end: string | null }>(
        `SELECT CASE WHEN jsonb_typeof(words) = 'array' THEN jsonb_array_length(words) ELSE 0 END::int AS word_count,
                CASE
                  WHEN jsonb_typeof(words) = 'array' THEN (
                    SELECT MAX((elem->>'e')::numeric)
                    FROM jsonb_array_elements(words) AS elem
                    WHERE elem ? 'e' AND (elem->>'e') ~ '^-?[0-9]+(\\.[0-9]+)?$'
                  )
                  ELSE NULL
                END::text AS last_end
         FROM transcripts
         WHERE project_id = $1`,
        [id],
      );
      const wordCount = Number(tr.rows[0]?.word_count ?? 0);
      const lastEnd = Number.parseFloat(tr.rows[0]?.last_end ?? "0") || 0;
      if (wordCount === 0 || lastEnd < durationSec * 0.6) {
        hasUsableTranscript = false;
      }
    }

    let step: RestartFrom = "ingest";
    if (restartFrom === "analyze" && hasUsableTranscript) {
      step = "analyze";
    } else if (
      (restartFrom === "transcribe" || restartFrom === "analyze") &&
      row.audio_r2_key
    ) {
      step = "transcribe";
    } else if (restartFrom === "ingest") {
      step = "ingest";
    } else if (restartFrom) {
      // Forced restart during ingest/transcribe/analyze where the requested
      // stage's inputs aren't ready yet: fall back to what we can actually run.
      step =
        row.proxy_r2_key && row.audio_r2_key
          ? hasUsableTranscript
            ? "analyze"
            : "transcribe"
          : "ingest";
    } else if (row.proxy_r2_key && row.audio_r2_key) {
      step = hasUsableTranscript ? "analyze" : "transcribe";
    }

    const status =
      step === "analyze"
        ? "analyzing"
        : step === "transcribe"
          ? "transcribing"
          : "ingesting";
    const initial = INITIAL_PROGRESS[step];

    // Enforce at most one active/waiting/delayed pipeline job per project.
    // Completed and failed jobs are ignored so real restarts are never blocked.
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

    if (step === "ingest") {
      await pool.query(
        `UPDATE projects
         SET status = $1,
             error_message = NULL,
             proxy_r2_key = NULL,
             audio_r2_key = NULL,
             progress_percent = $3,
             progress_label = $4,
             pipeline_run_id = $5,
             updated_at = NOW()
         WHERE id = $2`,
        [status, id, initial.percent, initial.label, runId],
      );
    } else {
      await pool.query(
        `UPDATE projects
         SET status = $1,
             error_message = NULL,
             progress_percent = $3,
             progress_label = $4,
             pipeline_run_id = $5,
             updated_at = NOW()
         WHERE id = $2`,
        [status, id, initial.percent, initial.label, runId],
      );
    }

    try {
      await addMediaFastJob(
        step,
        { projectId: id, runId },
        { jobId: `${step}-${id}-${runId}` },
      );
    } catch (queueErr) {
      await pool
        .query(
          `UPDATE projects
           SET status = 'failed',
               error_message = $1,
               progress_percent = NULL,
               progress_label = NULL,
               updated_at = NOW()
           WHERE id = $2`,
          [
            `Could not queue processing: ${queueErr instanceof Error ? queueErr.message : "queue unavailable"}`.slice(
              0,
              1000,
            ),
            id,
          ],
        )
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

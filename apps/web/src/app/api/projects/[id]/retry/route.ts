import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import { getMediaFastQueue } from "@/lib/redis";
import {
  requireProjectRole,
  resolveProjectAccess,
} from "@/lib/workspace";

type RestartFrom = "ingest" | "transcribe" | "analyze";

/**
 * Restart a failed project from the last step that didn't finish (reusing the
 * already-uploaded video), or reprocess a ready project from a chosen stage.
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
    };
    const restartFrom: RestartFrom | undefined =
      body.restartFrom === "ingest" ||
      body.restartFrom === "transcribe" ||
      body.restartFrom === "analyze"
        ? body.restartFrom
        : undefined;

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
      row.status !== "ready"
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
      const tr = await pool.query<{ words: unknown }>(
        "SELECT words FROM transcripts WHERE project_id = $1",
        [id],
      );
      const rawWords = tr.rows[0]?.words;
      const words = Array.isArray(rawWords) ? rawWords : [];
      const lastEnd = words.reduce((max, w) => {
        const end = Number((w as { e?: unknown } | null)?.e);
        return Number.isFinite(end) ? Math.max(max, end) : max;
      }, 0);
      if (words.length === 0 || lastEnd < durationSec * 0.6) {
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
    } else if (row.proxy_r2_key && row.audio_r2_key) {
      step = hasUsableTranscript ? "analyze" : "transcribe";
    }

    const status =
      step === "analyze"
        ? "analyzing"
        : step === "transcribe"
          ? "transcribing"
          : "ingesting";

    if (step === "ingest") {
      await pool.query(
        `UPDATE projects
         SET status = $1, error_message = NULL, proxy_r2_key = NULL, audio_r2_key = NULL
         WHERE id = $2`,
        [status, id],
      );
    } else {
      await pool.query(
        "UPDATE projects SET status = $1, error_message = NULL WHERE id = $2",
        [status, id],
      );
    }
    await getMediaFastQueue().add(step, { projectId: id });

    return NextResponse.json({ projectId: id, status, step });
  } catch (err) {
    console.error("[POST /api/projects/:id/retry]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to retry project" },
      { status: 500 },
    );
  }
}

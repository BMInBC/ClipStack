import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import { getMediaFastQueue } from "@/lib/redis";
import {
  requireProjectRole,
  resolveProjectAccess,
} from "@/lib/workspace";

/**
 * Restart a failed project from the last step that didn't finish, reusing the
 * already-uploaded video (no re-upload needed).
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

    const res = await pool.query<{
      status: string;
      source_r2_key: string | null;
      proxy_r2_key: string | null;
      audio_r2_key: string | null;
      has_transcript: boolean;
    }>(
      `SELECT p.status, p.source_r2_key, p.proxy_r2_key, p.audio_r2_key,
              EXISTS (SELECT 1 FROM transcripts t WHERE t.project_id = p.id) AS has_transcript
       FROM projects p WHERE p.id = $1`,
      [id],
    );
    const row = res.rows[0];
    if (!row) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    if (row.status !== "failed") {
      return NextResponse.json(
        { error: "Only failed projects can be retried." },
        { status: 409 },
      );
    }
    if (!row.source_r2_key) {
      return NextResponse.json(
        { error: "The original video is missing. Please upload it again." },
        { status: 400 },
      );
    }

    let step: "ingest" | "transcribe" | "analyze" = "ingest";
    let status: "ingesting" | "transcribing" | "analyzing" = "ingesting";
    if (row.proxy_r2_key && row.audio_r2_key) {
      if (row.has_transcript) {
        step = "analyze";
        status = "analyzing";
      } else {
        step = "transcribe";
        status = "transcribing";
      }
    }

    await pool.query(
      "UPDATE projects SET status = $1, error_message = NULL WHERE id = $2",
      [status, id],
    );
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

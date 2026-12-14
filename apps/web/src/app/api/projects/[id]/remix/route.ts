import { NextResponse } from "next/server";
import { remixRequestSchema } from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import { getMediaFastQueue } from "@/lib/redis";
import {
  requireProjectRole,
  resolveProjectAccess,
} from "@/lib/workspace";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const { id } = await context.params;
    const body = (await request.json()) as unknown;
    const parsed = remixRequestSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid remix request", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const access = await resolveProjectAccess(auth.user.id, id);
    if (!access) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const roleErr = requireProjectRole(access.role, ["owner", "editor"]);
    if (roleErr) return roleErr;

    const res = await pool.query<{ has_transcript: boolean }>(
      "SELECT (id IS NOT NULL) AS has_transcript FROM transcripts WHERE project_id = $1",
      [id],
    );

    const row = res.rows[0];
    if (!row?.has_transcript) {
      return NextResponse.json(
        { error: "Transcript is not ready yet for this project" },
        { status: 400 },
      );
    }

    const queue = getMediaFastQueue();
    await queue.add("remix", {
      projectId: id,
      prompt: parsed.data.prompt,
      mode: parsed.data.mode,
      replaceExisting: parsed.data.replaceExisting,
    });

    return NextResponse.json(
      { projectId: id, status: "remixing" },
      { status: 202 },
    );
  } catch (err) {
    console.error("[POST /api/projects/[id]/remix]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to queue remix" },
      { status: 500 },
    );
  }
}

import { NextResponse } from "next/server";
import { uploadCompleteSchema } from "@clipstack/shared";
import { completeMultipartUpload } from "@clipstack/shared/storage";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import { getMediaFastQueue } from "@/lib/redis";
import {
  requireProjectRole,
  resolveProjectAccess,
} from "@/lib/workspace";

export async function POST(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const body = (await request.json()) as unknown;
    const parsed = uploadCompleteSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid multipart completion payload", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const { projectId, uploadId, parts } = parsed.data;

    const access = await resolveProjectAccess(auth.user.id, projectId);
    if (!access) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const roleErr = requireProjectRole(access.role, ["owner", "editor"]);
    if (roleErr) return roleErr;

    if (!access.project.source_r2_key) {
      return NextResponse.json({ error: "Missing source key" }, { status: 400 });
    }

    await completeMultipartUpload(access.project.source_r2_key, uploadId, parts);

    await pool.query(
      "UPDATE projects SET status = 'ingesting', error_message = NULL WHERE id = $1",
      [projectId],
    );

    const queue = getMediaFastQueue();
    await queue.add("ingest", { projectId });

    return NextResponse.json({
      projectId,
      status: "ingesting",
    });
  } catch (err) {
    console.error("[POST /api/uploads/complete]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to complete upload" },
      { status: 500 },
    );
  }
}

import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import {
  formatUserFriendlyError,
  uploadCompleteSchema,
} from "@clipstack/shared";
import { nowIso } from "@clipstack/shared/firestore";
import { completeMultipartUpload } from "@clipstack/shared/storage";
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

export const maxDuration = 60;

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
    if (access.project.status !== "uploading") {
      return NextResponse.json({
        projectId,
        status: access.project.status,
      });
    }

    const existingQueue = await getProjectPipelineQueueState(projectId);
    if (existingQueue.state !== "none") {
      return NextResponse.json({
        projectId,
        status: access.project.status,
        queueState: existingQueue.state,
      });
    }

    await completeMultipartUpload(access.project.source_r2_key, uploadId, parts);

    const runId = randomUUID();
    await db.collection(COLLECTIONS.projects).doc(projectId).update({
      status: "ingesting",
      error_message: null,
      progress_percent: 5,
      progress_label: "Starting video ingest...",
      pipeline_run_id: runId,
      updated_at: nowIso(),
    });

    try {
      await addMediaFastJob(
        "ingest",
        { projectId, runId },
        { jobId: `ingest-${projectId}-${runId}` },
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

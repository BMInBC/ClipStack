import { NextResponse } from "next/server";
import {
  adminProjectRemoveSchema,
  getImportConfig,
  shouldFlagRepeatInfringer,
} from "@clipstack/shared";
import { batchDeleteRefs, nowIso } from "@clipstack/shared/firestore";
import { deleteObjectsFromS3 } from "@clipstack/shared/storage";
import { writeAdminAuditLog } from "@/lib/admin-audit";
import { requireAdminUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAdminUser(request);
    if (auth.response) return auth.response;

    const { id: projectId } = await context.params;
    const rawBody = await request.json().catch(() => ({}));
    const parsed = adminProjectRemoveSchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstErr =
        parsed.error.issues[0]?.message || "Invalid removal request payload";
      return NextResponse.json({ error: firstErr }, { status: 400 });
    }

    const { reportId, reason, markValidInfringement } = parsed.data;

    const projRef = db.collection(COLLECTIONS.projects).doc(projectId);
    const projSnap = await projRef.get();
    if (!projSnap.exists) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const project = projSnap.data() as Record<string, unknown>;
    const ownerId = String(project.user_id ?? "");

    const [clipsSnap, assetsSnap, transcriptSnap] = await Promise.all([
      db.collection(COLLECTIONS.clips).where("project_id", "==", projectId).get(),
      db.collection(COLLECTIONS.writtenAssets).where("project_id", "==", projectId).get(),
      db.collection(COLLECTIONS.transcripts).doc(projectId).get(),
    ]);

    const keysToDelete: Array<string | null | undefined> = [
      project.source_r2_key as string | null | undefined,
      project.proxy_r2_key as string | null | undefined,
      project.audio_r2_key as string | null | undefined,
      project.face_track_r2_key as string | null | undefined,
      project.edit_timeline_r2_key as string | null | undefined,
      transcriptSnap.exists
        ? (transcriptSnap.data()?.words_r2_key as string | null | undefined)
        : null,
      ...clipsSnap.docs.flatMap((c) => [
        c.data().output_r2_key as string | null | undefined,
        c.data().srt_r2_key as string | null | undefined,
      ]),
    ];

    const deletedObjects = await deleteObjectsFromS3(keysToDelete);
    const ts = nowIso();

    if (reportId) {
      const reportPatch: Record<string, unknown> = {
        status: "valid_removed",
        resolved_by: auth.user.id,
        resolved_at: ts,
      };
      if (reason !== undefined) reportPatch.admin_notes = reason;
      await db
        .collection(COLLECTIONS.contentReports)
        .doc(reportId)
        .update(reportPatch)
        .catch(() => {});
    }

    await batchDeleteRefs(db, [
      ...clipsSnap.docs.map((d) => d.ref),
      ...assetsSnap.docs.map((d) => d.ref),
      ...(transcriptSnap.exists ? [transcriptSnap.ref] : []),
      projRef,
    ]);

    let updatedUser: {
      id: string;
      valid_infringement_count: number;
      repeat_infringer_flagged_at: string | null;
    } | null = null;

    if (markValidInfringement && ownerId) {
      const cfg = getImportConfig();
      const userRef = db.collection(COLLECTIONS.users).doc(ownerId);
      updatedUser = await db.runTransaction(async (tx) => {
        const userSnap = await tx.get(userRef);
        if (!userSnap.exists) return null;
        const u = userSnap.data() as Record<string, unknown>;
        const nextCount = (Number(u.valid_infringement_count ?? 0) || 0) + 1;
        let flaggedAt =
          typeof u.repeat_infringer_flagged_at === "string"
            ? u.repeat_infringer_flagged_at
            : null;
        const patch: Record<string, unknown> = {
          valid_infringement_count: nextCount,
        };
        if (
          shouldFlagRepeatInfringer(nextCount, cfg.repeatInfringerThreshold) &&
          !flaggedAt
        ) {
          flaggedAt = ts;
          patch.repeat_infringer_flagged_at = ts;
        }
        tx.update(userRef, patch);
        return {
          id: userSnap.id,
          valid_infringement_count: nextCount,
          repeat_infringer_flagged_at: flaggedAt,
        };
      });
    }

    const ownerSnapForLog = ownerId
      ? await db.collection(COLLECTIONS.users).doc(ownerId).get()
      : null;
    const ownerEmailForLog =
      typeof ownerSnapForLog?.data()?.email === "string"
        ? String(ownerSnapForLog.data()?.email)
        : null;

    await writeAdminAuditLog({
      action: "project_remove",
      adminUserId: auth.user.id,
      adminEmail: auth.user.email,
      targetType: "project",
      targetId: projectId,
      targetLabel: String(project.title ?? projectId),
      reason: reason?.trim() || null,
      metadata: {
        ownerId: ownerId || null,
        ownerEmail: ownerEmailForLog,
        reportId: reportId ?? null,
        markValidInfringement,
        deletedObjects,
        deletedClips: clipsSnap.size,
        deletedWrittenAssets: assetsSnap.size,
        deletedTranscript: transcriptSnap.exists,
      },
    });

    return NextResponse.json({
      removedProjectId: projectId,
      deletedObjects,
      deletedClips: clipsSnap.size,
      deletedWrittenAssets: assetsSnap.size,
      ownerModeration: updatedUser,
    });
  } catch (err) {
    console.error("[POST /api/admin/projects/[id]/remove]", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Failed to remove project and source files",
      },
      { status: 500 },
    );
  }
}

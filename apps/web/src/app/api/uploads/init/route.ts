import { NextResponse } from "next/server";
import {
  RIGHTS_CONFIRMATION_TEXT,
  uploadInitSchema,
} from "@clipstack/shared";
import { newId, nowIso } from "@clipstack/shared/firestore";
import {
  getPresignedUploadPartUrl,
  initMultipartUpload,
} from "@clipstack/shared/storage";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import { sanitizeFilename } from "@/lib/format";
import {
  getUserPlanAndCreditSummary,
  requireProjectRole,
} from "@/lib/workspace";

function choosePartSizeBytes(sizeBytes: number): number {
  if (sizeBytes <= 500 * 1024 * 1024) return 8 * 1024 * 1024;
  return 16 * 1024 * 1024;
}

export async function POST(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;
    const user = auth.user;

    const body = (await request.json()) as unknown;
    const parsed = uploadInitSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid upload initialization payload", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const {
      filename,
      mimeType,
      sizeBytes,
      lastModified,
      title,
      lens,
      customPrompt,
      teamId,
      rightsTextVersion,
    } = parsed.data;

    const summary = await getUserPlanAndCreditSummary(
      user.id,
      teamId ?? null,
    );
    if (teamId) {
      const roleErr = requireProjectRole(summary.memberRole, [
        "owner",
        "editor",
      ]);
      if (roleErr) return roleErr;
    }

    if (sizeBytes > summary.planConfig.maxImportFileSizeBytes) {
      const maxGiB = (
        summary.planConfig.maxImportFileSizeBytes /
        (1024 * 1024 * 1024)
      ).toFixed(1);
      return NextResponse.json(
        {
          error: `File exceeds the ${maxGiB} GiB upload limit on the ${summary.planConfig.label} plan.`,
        },
        { status: 413 },
      );
    }

    if (summary.remainingCredits < 1) {
      return NextResponse.json(
        {
          error: `Insufficient credits on ${summary.planConfig.label} plan (${summary.usedCreditsThisMonth}/${summary.monthlyCreditsTotal} credits used this month).`,
        },
        { status: 403 },
      );
    }
    if (
      summary.memberMonthlyCap !== null &&
      summary.memberUsedThisMonth >= summary.memberMonthlyCap
    ) {
      return NextResponse.json(
        {
          error: `Your per-member monthly credit cap (${summary.memberMonthlyCap} credits) has been reached.`,
        },
        { status: 403 },
      );
    }

    const safeName = sanitizeFilename(filename);
    const derivedTitle =
      title?.trim() || safeName.replace(/\.[^/.]+$/, "").replace(/[_-]+/g, " ");

    const projectId = newId();
    const key = `raw/${projectId}/${safeName}`;
    const ts = nowIso();
    const confirmId = newId();

    const batch = db.batch();
    batch.set(db.collection(COLLECTIONS.projects).doc(projectId), {
      id: projectId,
      user_id: user.id,
      team_id: summary.team?.id ?? null,
      title: derivedTitle,
      source_type: "upload",
      source_url: null,
      lens,
      custom_prompt: customPrompt ?? null,
      status: "uploading",
      source_r2_key: key,
      proxy_r2_key: null,
      audio_r2_key: null,
      face_track_r2_key: null,
      edit_timeline_r2_key: null,
      duration_sec: null,
      fps: 30,
      width: null,
      height: null,
      error_message: null,
      analysis_credits_charged: 0,
      analysis_charged_at: null,
      media_purged_at: null,
      progress_percent: null,
      progress_label: null,
      pipeline_run_id: null,
      stage_started_at: null,
      clip_count: 0,
      updated_at: ts,
      created_at: ts,
    });
    batch.set(db.collection(COLLECTIONS.rightsConfirmations).doc(confirmId), {
      id: confirmId,
      user_id: user.id,
      project_id: projectId,
      source_type: "upload",
      source_url: null,
      checkbox_text_version: rightsTextVersion,
      checkbox_text: RIGHTS_CONFIRMATION_TEXT,
      created_at: ts,
    });
    await batch.commit();

    const partSize = choosePartSizeBytes(sizeBytes);
    const expiresInSeconds = 6 * 3600;
    const expiresAt = new Date(Date.now() + expiresInSeconds * 1000).toISOString();
    let uploadId: string;
    let parts: Array<{ partNumber: number; url: string }>;
    try {
      uploadId = await initMultipartUpload(key, mimeType);
      const totalParts = Math.max(1, Math.ceil(sizeBytes / partSize));
      await db
        .collection(COLLECTIONS.projects)
        .doc(projectId)
        .update({
          upload_id: uploadId,
          upload_part_size: partSize,
          upload_file_name: filename,
          upload_file_size: sizeBytes,
          upload_file_last_modified:
            typeof lastModified === "number" ? lastModified : null,
          updated_at: nowIso(),
        });
      parts = await Promise.all(
        Array.from({ length: totalParts }, async (_, idx) => {
          const partNumber = idx + 1;
          const url = await getPresignedUploadPartUrl(
            key,
            uploadId,
            partNumber,
            expiresInSeconds,
          );
          return { partNumber, url };
        }),
      );
    } catch (storageErr) {
      await db
        .collection(COLLECTIONS.projects)
        .doc(projectId)
        .delete()
        .catch(() => {});
      throw storageErr;
    }

    return NextResponse.json({
      projectId,
      uploadId,
      key,
      partSize,
      parts,
      expiresAt,
    });
  } catch (err) {
    console.error("[POST /api/uploads/init]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to initialize upload" },
      { status: 500 },
    );
  }
}

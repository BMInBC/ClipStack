import { NextResponse } from "next/server";
import {
  calculateVideoCredits,
  evaluateCreditCheck,
  formatMemberCapSummary,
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
import { chooseUploadPartSizeBytes } from "@/lib/upload-server";
import {
  getUserPlanAndCreditSummary,
  requireProjectRole,
  TeamAccessRemovedError,
} from "@/lib/workspace";

export const maxDuration = 60;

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
      durationSec,
      title,
      lens,
      customPrompt,
      teamId,
      rightsTextVersion,
    } = parsed.data;

    let summary;
    try {
      summary = await getUserPlanAndCreditSummary(user.id, teamId ?? null);
    } catch (err) {
      if (err instanceof TeamAccessRemovedError) {
        return NextResponse.json(
          {
            error: err.message,
            code: "TEAM_ACCESS_REMOVED",
            teamId: err.teamId,
            teamName: err.teamName,
          },
          { status: 403 },
        );
      }
      throw err;
    }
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

    const requiredCredits =
      typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 0
        ? calculateVideoCredits(durationSec)
        : 1;
    const creditCheck = evaluateCreditCheck({
      planTier: summary.planTier,
      extraSeats: summary.extraSeats,
      usedCreditsInPeriod: summary.usedCreditsThisMonth,
      requiredCredits,
      memberMonthlyCap: summary.team ? summary.memberMonthlyCap : null,
      memberUsedInPeriod: summary.team ? summary.memberUsedThisMonth : undefined,
    });
    if (!creditCheck.allowed) {
      return NextResponse.json(
        {
          error:
            creditCheck.reason ||
            (summary.team && summary.memberMonthlyCap !== null
              ? formatMemberCapSummary({
                  limit: summary.memberMonthlyCap,
                  used: summary.memberUsedThisMonth,
                  available: summary.memberAvailableCredits,
                })
              : `Insufficient credits on ${summary.planConfig.label} plan (${summary.usedCreditsThisMonth}/${summary.monthlyCreditsTotal} credits used this month).`),
          memberLimit: summary.memberMonthlyCap,
          memberUsed: summary.memberUsedThisMonth,
          memberAvailable: summary.memberAvailableCredits,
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

    const partSize = chooseUploadPartSizeBytes(sizeBytes);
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

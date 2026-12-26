import { NextResponse } from "next/server";
import {
  RIGHTS_CONFIRMATION_TEXT,
  uploadInitSchema,
} from "@clipstack/shared";
import {
  getPresignedUploadPartUrl,
  initMultipartUpload,
} from "@clipstack/shared/storage";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import { sanitizeFilename } from "@/lib/format";
import {
  getUserPlanAndCreditSummary,
  requireProjectRole,
} from "@/lib/workspace";

function choosePartSizeBytes(sizeBytes: number): number {
  if (sizeBytes <= 100 * 1024 * 1024) return 8 * 1024 * 1024; // 8 MiB
  if (sizeBytes <= 500 * 1024 * 1024) return 16 * 1024 * 1024; // 16 MiB
  return 32 * 1024 * 1024; // 32 MiB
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

    const projectRes = await pool.query<{ id: string }>(
      `INSERT INTO projects (user_id, team_id, title, source_type, source_url, lens, custom_prompt, status, source_r2_key)
       VALUES ($1, $2, $3, 'upload', NULL, $4, $5, 'uploading', '')
       RETURNING id`,
      [user.id, summary.team?.id ?? null, derivedTitle, lens, customPrompt ?? null],
    );

    const projectId = projectRes.rows[0]!.id;
    const key = `raw/${projectId}/${safeName}`;

    await pool.query("UPDATE projects SET source_r2_key = $1 WHERE id = $2", [
      key,
      projectId,
    ]);

    await pool.query(
      `INSERT INTO rights_confirmations (
         user_id, project_id, source_type, source_url, checkbox_text_version, checkbox_text
       ) VALUES ($1, $2, 'upload', NULL, $3, $4)`,
      [user.id, projectId, rightsTextVersion, RIGHTS_CONFIRMATION_TEXT],
    );

    const partSize = choosePartSizeBytes(sizeBytes);
    const expiresInSeconds = 6 * 3600;
    const expiresAt = new Date(Date.now() + expiresInSeconds * 1000).toISOString();
    let uploadId: string;
    let parts: Array<{ partNumber: number; url: string }>;
    try {
      uploadId = await initMultipartUpload(key, mimeType);
      const totalParts = Math.max(1, Math.ceil(sizeBytes / partSize));
      parts = await Promise.all(
        Array.from({ length: totalParts }, async (_, idx) => {
          const partNumber = idx + 1;
          // 6-hour expiry so large multi-hour videos never fail mid-upload on slow connections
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
      await pool
        .query("DELETE FROM projects WHERE id = $1", [projectId])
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

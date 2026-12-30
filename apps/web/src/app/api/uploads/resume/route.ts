import { NextResponse } from "next/server";
import { z } from "zod";
import {
  ALLOWED_VIDEO_MIME_TYPES,
  RIGHTS_CONFIRMATION_TEXT,
  RIGHTS_CONFIRMATION_VERSION,
} from "@clipstack/shared";
import { newId, nowIso } from "@clipstack/shared/firestore";
import {
  getPresignedUploadPartUrl,
  initMultipartUpload,
} from "@clipstack/shared/storage";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import { validateResumeFileMatch } from "@/lib/multipart-upload";
import { resolveR2MultipartUploadState } from "@/lib/upload-server";
import {
  getUserPlanAndCreditSummary,
  requireProjectRole,
  resolveProjectAccess,
} from "@/lib/workspace";

const PART_URL_EXPIRES_IN_SECONDS = 6 * 3600;

const uploadResumeSchema = z.object({
  projectId: z.string().uuid(),
  uploadId: z.string().min(1).optional(),
  filename: z.string().trim().min(1).max(255).optional(),
  sizeBytes: z.number().int().positive(),
  lastModified: z.number().int().nonnegative().optional(),
  mimeType: z.enum(ALLOWED_VIDEO_MIME_TYPES).optional(),
  partSize: z.number().int().positive().optional(),
  restart: z.boolean().optional(),
  rightsConfirmed: z.boolean().optional(),
  rightsTextVersion: z.string().trim().min(1).max(64).optional(),
});

function chooseRestartPartSizeBytes(sizeBytes: number): number {
  if (sizeBytes <= 500 * 1024 * 1024) return 8 * 1024 * 1024;
  return 16 * 1024 * 1024;
}

export async function POST(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const rawBody = (await request.json().catch(() => null)) as unknown;
    const parsed = uploadResumeSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid resume upload payload", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const {
      projectId,
      uploadId: requestedUploadId,
      filename,
      sizeBytes,
      lastModified,
      mimeType,
      partSize: requestedPartSize,
      restart,
      rightsConfirmed,
      rightsTextVersion,
    } = parsed.data;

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
      return NextResponse.json(
        { error: "Upload is already completed or no longer in uploading state." },
        { status: 409 },
      );
    }

    const projRef = db.collection(COLLECTIONS.projects).doc(projectId);
    const [projSnap, rightsSnap] = await Promise.all([
      projRef.get(),
      db
        .collection(COLLECTIONS.rightsConfirmations)
        .where("project_id", "==", projectId)
        .limit(1)
        .get(),
    ]);
    const hasEarlierConsent = !rightsSnap.empty;
    if (!hasEarlierConsent) {
      if (rightsConfirmed !== true) {
        return NextResponse.json(
          {
            error: `Please check "${RIGHTS_CONFIRMATION_TEXT}" before resuming this upload.`,
            code: "RIGHTS_CONFIRMATION_REQUIRED",
          },
          { status: 400 },
        );
      }
      const confirmId = newId();
      await db.collection(COLLECTIONS.rightsConfirmations).doc(confirmId).set({
        id: confirmId,
        user_id: auth.user.id,
        project_id: projectId,
        source_type: "upload",
        source_url: null,
        checkbox_text_version: rightsTextVersion || RIGHTS_CONFIRMATION_VERSION,
        checkbox_text: RIGHTS_CONFIRMATION_TEXT,
        created_at: nowIso(),
      });
    }
    const projData = (projSnap.data() ?? {}) as Record<string, unknown>;

    const storedName =
      typeof projData.upload_file_name === "string" && projData.upload_file_name.trim()
        ? projData.upload_file_name
        : null;
    const storedSize =
      typeof projData.upload_file_size === "number" &&
      Number.isFinite(projData.upload_file_size)
        ? projData.upload_file_size
        : null;
    const storedLastModified =
      typeof projData.upload_file_last_modified === "number" &&
      Number.isFinite(projData.upload_file_last_modified)
        ? projData.upload_file_last_modified
        : null;
    const storedUploadId =
      typeof projData.upload_id === "string" && projData.upload_id.trim()
        ? projData.upload_id.trim()
        : null;
    const storedPartSize =
      typeof projData.upload_part_size === "number" &&
      Number.isFinite(projData.upload_part_size)
        ? projData.upload_part_size
        : null;

    if (restart) {
      const summary = await getUserPlanAndCreditSummary(
        auth.user.id,
        access.project.team_id ?? null,
      );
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

      const partSize = chooseRestartPartSizeBytes(sizeBytes);
      const totalParts = Math.max(1, Math.ceil(sizeBytes / partSize));
      const newUploadId = await initMultipartUpload(
        access.project.source_r2_key,
        mimeType || "video/mp4",
      );
      await projRef.update({
        upload_id: newUploadId,
        upload_part_size: partSize,
        upload_file_name: filename ?? storedName ?? null,
        upload_file_size: sizeBytes,
        upload_file_last_modified:
          typeof lastModified === "number" ? lastModified : null,
        progress_percent: 0,
        progress_label: null,
        error_message: null,
        updated_at: nowIso(),
      });

      const expiresAt = new Date(
        Date.now() + PART_URL_EXPIRES_IN_SECONDS * 1000,
      ).toISOString();
      const parts = await Promise.all(
        Array.from({ length: totalParts }, async (_, idx) => {
          const partNumber = idx + 1;
          const url = await getPresignedUploadPartUrl(
            access.project.source_r2_key!,
            newUploadId,
            partNumber,
            PART_URL_EXPIRES_IN_SECONDS,
          );
          return { partNumber, url };
        }),
      );

      return NextResponse.json({
        projectId,
        uploadId: newUploadId,
        key: access.project.source_r2_key,
        partSize,
        totalParts,
        completedParts: {},
        uploadedPartsCount: 0,
        uploadedBytes: 0,
        percent: 0,
        parts,
        expiresAt,
        restarted: true,
      });
    }

    // Verify file identity (name, size, lastModified) against the original upload
    const match = validateResumeFileMatch(
      {
        name: filename ?? storedName ?? "",
        size: sizeBytes,
        lastModified:
          typeof lastModified === "number"
            ? lastModified
            : storedLastModified ?? 0,
      },
      {
        fileName: filename ? storedName : null,
        fileSize: storedSize,
        fileLastModified:
          typeof lastModified === "number" ? storedLastModified : null,
      },
    );
    if (!match.ok) {
      return NextResponse.json(
        {
          error: match.reason,
          code: "FILE_MISMATCH",
          mismatchFields: match.mismatchFields,
        },
        { status: 400 },
      );
    }

    const r2State = await resolveR2MultipartUploadState({
      sourceKey: access.project.source_r2_key,
      storedUploadId,
      requestedUploadId,
      fileSizeBytes: sizeBytes,
      storedPartSize,
      requestedPartSize,
    });

    if (!r2State.active || !r2State.uploadId || !r2State.partSize || !r2State.totalParts) {
      return NextResponse.json(
        {
          error:
            "The previous upload session has expired in storage. Start a fresh upload to continue.",
          code: "UPLOAD_SESSION_EXPIRED",
        },
        { status: 410 },
      );
    }

    // Persist discovered uploadId / missing file metadata so subsequent checks stay in sync
    const syncPatch: Record<string, unknown> = {};
    if (r2State.uploadId !== storedUploadId) {
      syncPatch.upload_id = r2State.uploadId;
    }
    if (!storedPartSize && r2State.partSize) {
      syncPatch.upload_part_size = r2State.partSize;
    }
    if (!storedName && filename) {
      syncPatch.upload_file_name = filename;
    }
    if (!storedSize) {
      syncPatch.upload_file_size = sizeBytes;
    }
    if (!storedLastModified && typeof lastModified === "number" && lastModified > 0) {
      syncPatch.upload_file_last_modified = lastModified;
    }
    if (Object.keys(syncPatch).length > 0) {
      syncPatch.updated_at = nowIso();
      await projRef.update(syncPatch).catch(() => {});
    }

    const expiresAt = new Date(
      Date.now() + PART_URL_EXPIRES_IN_SECONDS * 1000,
    ).toISOString();

    const parts = await Promise.all(
      Array.from({ length: r2State.totalParts }, async (_, idx) => {
        const partNumber = idx + 1;
        if (r2State.completedParts[partNumber]) {
          return { partNumber, url: "" };
        }
        const url = await getPresignedUploadPartUrl(
          access.project.source_r2_key!,
          r2State.uploadId!,
          partNumber,
          PART_URL_EXPIRES_IN_SECONDS,
        );
        return { partNumber, url };
      }),
    );

    return NextResponse.json({
      projectId,
      uploadId: r2State.uploadId,
      key: access.project.source_r2_key,
      partSize: r2State.partSize,
      totalParts: r2State.totalParts,
      completedParts: r2State.completedParts,
      uploadedPartsCount: r2State.uploadedPartsCount,
      uploadedBytes: r2State.uploadedBytes,
      percent: r2State.percent ?? 0,
      parts,
      expiresAt,
      restarted: false,
    });
  } catch (err) {
    console.error("[POST /api/uploads/resume]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to resume upload" },
      { status: 500 },
    );
  }
}

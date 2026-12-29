import { NextResponse } from "next/server";
import { z } from "zod";
import {
  findActiveMultipartUploadId,
  getPresignedUploadPartUrl,
  listMultipartUploadParts,
} from "@clipstack/shared/storage";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import {
  requireProjectRole,
  resolveProjectAccess,
} from "@/lib/workspace";

const PART_URL_EXPIRES_IN_SECONDS = 6 * 3600;

const uploadResumeSchema = z.object({
  projectId: z.string().uuid(),
  uploadId: z.string().min(1).optional(),
  sizeBytes: z.number().int().positive(),
  partSize: z.number().int().positive().optional(),
});

function inferPartSizeBytes(params: {
  storedPartSize?: unknown;
  requestedPartSize?: number;
  uploadedParts: Array<{ partNumber: number; size: number }>;
  totalSizeBytes: number;
}): number {
  if (
    typeof params.storedPartSize === "number" &&
    Number.isFinite(params.storedPartSize) &&
    params.storedPartSize >= 5 * 1024 * 1024
  ) {
    return params.storedPartSize;
  }
  if (
    typeof params.requestedPartSize === "number" &&
    Number.isFinite(params.requestedPartSize) &&
    params.requestedPartSize >= 5 * 1024 * 1024
  ) {
    return params.requestedPartSize;
  }
  // Infer from the first non-final uploaded part in R2 (all non-final multipart chunks have equal size)
  const sorted = [...params.uploadedParts].sort(
    (a, b) => a.partNumber - b.partNumber,
  );
  const fullPart = sorted.find(
    (p) => p.size >= 5 * 1024 * 1024 && p.size % (1024 * 1024) === 0,
  );
  if (fullPart) return fullPart.size;
  if (params.totalSizeBytes <= 100 * 1024 * 1024) return 8 * 1024 * 1024;
  if (params.totalSizeBytes <= 500 * 1024 * 1024) return 16 * 1024 * 1024;
  return 32 * 1024 * 1024;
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

    const { projectId, uploadId: requestedUploadId, sizeBytes, partSize: requestedPartSize } =
      parsed.data;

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

    const projSnap = await db.collection(COLLECTIONS.projects).doc(projectId).get();
    const projData = (projSnap.data() ?? {}) as Record<string, unknown>;
    const storedSize =
      typeof projData.upload_file_size === "number"
        ? projData.upload_file_size
        : null;
    if (storedSize !== null && storedSize !== sizeBytes) {
      return NextResponse.json(
        {
          error:
            "The selected file size does not match the original upload. Please select the exact same video file to resume.",
        },
        { status: 400 },
      );
    }

    let uploadId =
      (typeof projData.upload_id === "string" && projData.upload_id.trim()) ||
      requestedUploadId?.trim() ||
      null;

    if (!uploadId) {
      uploadId = await findActiveMultipartUploadId(access.project.source_r2_key);
    }

    if (!uploadId) {
      return NextResponse.json(
        {
          error:
            "The previous upload session has expired in storage. Please start a fresh upload.",
          code: "UPLOAD_SESSION_EXPIRED",
        },
        { status: 410 },
      );
    }

    let uploadedParts: Array<{ partNumber: number; etag: string; size: number }>;
    try {
      uploadedParts = await listMultipartUploadParts(
        access.project.source_r2_key,
        uploadId,
      );
    } catch (err) {
      const code = (err as { name?: string; Code?: string })?.name ??
        (err as { Code?: string })?.Code;
      if (code === "NoSuchUpload") {
        return NextResponse.json(
          {
            error:
              "The previous upload session has expired in storage. Please start a fresh upload.",
            code: "UPLOAD_SESSION_EXPIRED",
          },
          { status: 410 },
        );
      }
      throw err;
    }

    const partSize = inferPartSizeBytes({
      storedPartSize: projData.upload_part_size,
      requestedPartSize,
      uploadedParts,
      totalSizeBytes: sizeBytes,
    });
    const totalParts = Math.max(1, Math.ceil(sizeBytes / partSize));

    const completedParts: Record<number, string> = {};
    for (const part of uploadedParts) {
      const expectedStart = (part.partNumber - 1) * partSize;
      const expectedSize = Math.min(partSize, Math.max(0, sizeBytes - expectedStart));
      // Only trust parts whose size matches the selected file's exact byte slice
      if (
        part.partNumber >= 1 &&
        part.partNumber <= totalParts &&
        part.size === expectedSize
      ) {
        completedParts[part.partNumber] = part.etag;
      }
    }

    const expiresAt = new Date(
      Date.now() + PART_URL_EXPIRES_IN_SECONDS * 1000,
    ).toISOString();

    const parts = await Promise.all(
      Array.from({ length: totalParts }, async (_, idx) => {
        const partNumber = idx + 1;
        if (completedParts[partNumber]) {
          return { partNumber, url: "" };
        }
        const url = await getPresignedUploadPartUrl(
          access.project.source_r2_key!,
          uploadId!,
          partNumber,
          PART_URL_EXPIRES_IN_SECONDS,
        );
        return { partNumber, url };
      }),
    );

    return NextResponse.json({
      projectId,
      uploadId,
      key: access.project.source_r2_key,
      partSize,
      totalParts,
      completedParts,
      parts,
      expiresAt,
    });
  } catch (err) {
    console.error("[POST /api/uploads/resume]", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : "Failed to resume upload session",
      },
      { status: 500 },
    );
  }
}

import { NextResponse } from "next/server";
import { uploadSignPartSchema } from "@clipstack/shared";
import { getPresignedUploadPartUrl } from "@clipstack/shared/storage";
import { requireAuthenticatedUser } from "@/lib/auth";
import {
  requireProjectRole,
  resolveProjectAccess,
} from "@/lib/workspace";

export const maxDuration = 60;

const PART_URL_EXPIRES_IN_SECONDS = 6 * 3600;

export async function POST(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const body = (await request.json()) as unknown;
    const parsed = uploadSignPartSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid sign-part payload", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const { projectId, uploadId, partNumber } = parsed.data;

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
        { error: "Upload is no longer in progress for this project" },
        { status: 409 },
      );
    }

    const url = await getPresignedUploadPartUrl(
      access.project.source_r2_key,
      uploadId,
      partNumber,
      PART_URL_EXPIRES_IN_SECONDS,
    );
    const expiresAt = new Date(
      Date.now() + PART_URL_EXPIRES_IN_SECONDS * 1000,
    ).toISOString();

    return NextResponse.json({
      partNumber,
      url,
      expiresAt,
    });
  } catch (err) {
    console.error("[POST /api/uploads/sign-part]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to refresh upload link" },
      { status: 500 },
    );
  }
}

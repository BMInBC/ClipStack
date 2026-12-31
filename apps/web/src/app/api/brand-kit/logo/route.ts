import { NextResponse } from "next/server";
import { hasPlanFeature } from "@clipstack/shared";
import { getPresignedGetUrl, uploadBufferToS3 } from "@clipstack/shared/storage";
import { evaluateAssetEditPermission } from "@/lib/asset-permissions";
import { requireAuthenticatedUser } from "@/lib/auth";
import { getUserPlanAndCreditSummary } from "@/lib/workspace";

const ALLOWED_LOGO_TYPES = new Map<string, string>([
  ["image/png", "png"],
  ["image/webp", "webp"],
  ["image/jpeg", "jpg"],
]);

const MAX_LOGO_BYTES = 2 * 1024 * 1024; // 2 MiB

export async function POST(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const url = new URL(request.url);
    const scopeParam = url.searchParams.get("scope");
    const teamIdParam = url.searchParams.get("teamId");
    const requestedTeam =
      scopeParam === "team" || Boolean(teamIdParam)
        ? teamIdParam || undefined
        : null;
    const summary = await getUserPlanAndCreditSummary(
      auth.user.id,
      requestedTeam,
    );

    if (!hasPlanFeature(summary.planTier, "brand_kits")) {
      return NextResponse.json(
        { error: "Brand Kit logo uploads require Starter or Pro plan." },
        { status: 403 },
      );
    }

    const isTeamScope = Boolean(summary.team) && requestedTeam !== null;
    if (isTeamScope && summary.team) {
      const perm = evaluateAssetEditPermission({ role: summary.team.role });
      if (!perm.allowed) {
        return NextResponse.json(
          { error: "Only team owners and editors can upload a team Brand Kit logo." },
          { status: 403 },
        );
      }
    }

    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      return NextResponse.json(
        { error: "Logo image file is required" },
        { status: 400 },
      );
    }

    const ext = ALLOWED_LOGO_TYPES.get(file.type);
    if (!ext) {
      return NextResponse.json(
        { error: "Unsupported logo format. Please upload PNG, WebP, or JPG." },
        { status: 400 },
      );
    }

    if (file.size <= 0 || file.size > MAX_LOGO_BYTES) {
      return NextResponse.json(
        { error: "Logo file size must be between 1 byte and 2 MB." },
        { status: 400 },
      );
    }

    const buf = Buffer.from(await file.arrayBuffer());
    const scopeFolder =
      isTeamScope && summary.team
        ? `team-${summary.team.id}`
        : `user-${auth.user.id}`;
    const key = `brand-kits/${scopeFolder}/logo-${Date.now()}.${ext}`;

    await uploadBufferToS3(key, buf, file.type);
    const logoUrl = await getPresignedGetUrl(key, 3600);

    return NextResponse.json({ logoR2Key: key, logoUrl });
  } catch (err) {
    console.error("[POST /api/brand-kit/logo]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to upload logo" },
      { status: 500 },
    );
  }
}

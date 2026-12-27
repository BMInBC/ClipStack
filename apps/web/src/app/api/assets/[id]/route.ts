import { NextResponse } from "next/server";
import { assetUpdateSchema } from "@clipstack/shared";
import { nowIso } from "@clipstack/shared/firestore";
import { evaluateAssetEditPermission } from "@/lib/asset-permissions";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import { resolveProjectAccess } from "@/lib/workspace";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const { id } = await context.params;
    const body = (await request.json()) as unknown;
    const parsed = assetUpdateSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid asset payload", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const assetRef = db.collection(COLLECTIONS.writtenAssets).doc(id);
    const snap = await assetRef.get();
    if (!snap.exists) {
      return NextResponse.json(
        { error: "Written asset not found" },
        { status: 404 },
      );
    }
    const existing = snap.data() as Record<string, unknown>;

    const access = await resolveProjectAccess(
      auth.user.id,
      String(existing.project_id ?? ""),
    );
    const decision = evaluateAssetEditPermission(access);
    if (!decision.allowed) {
      return NextResponse.json(
        { error: decision.error },
        { status: decision.status },
      );
    }

    const updatedAt = nowIso();
    await assetRef.update({
      content_md: parsed.data.content_md,
      updated_at: updatedAt,
    });

    return NextResponse.json({
      asset: {
        id: snap.id,
        project_id: existing.project_id,
        clip_id: existing.clip_id ?? null,
        platform: existing.platform,
        content_md: parsed.data.content_md,
        updated_at: updatedAt,
      },
    });
  } catch (err) {
    console.error("[PATCH /api/assets/[id]]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to save asset" },
      { status: 500 },
    );
  }
}

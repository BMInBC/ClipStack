import { NextResponse } from "next/server";
import { assetUpdateSchema } from "@clipstack/shared";
import { evaluateAssetEditPermission } from "@/lib/asset-permissions";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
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

    const lookup = await pool.query<{ id: string; project_id: string }>(
      "SELECT id, project_id FROM written_assets WHERE id = $1",
      [id],
    );
    const existing = lookup.rows[0];
    if (!existing) {
      return NextResponse.json(
        { error: "Written asset not found" },
        { status: 404 },
      );
    }

    const access = await resolveProjectAccess(auth.user.id, existing.project_id);
    const decision = evaluateAssetEditPermission(access);
    if (!decision.allowed) {
      return NextResponse.json(
        { error: decision.error },
        { status: decision.status },
      );
    }

    const res = await pool.query(
      `UPDATE written_assets
       SET content_md = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING id, project_id, clip_id, platform, content_md, updated_at`,
      [parsed.data.content_md, id],
    );

    const asset = res.rows[0];
    if (!asset) {
      return NextResponse.json(
        { error: "Written asset not found" },
        { status: 404 },
      );
    }

    return NextResponse.json({ asset });
  } catch (err) {
    console.error("[PATCH /api/assets/[id]]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to save asset" },
      { status: 500 },
    );
  }
}

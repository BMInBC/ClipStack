import { NextResponse } from "next/server";
import { assetUpdateSchema } from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";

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

    const res = await pool.query(
      `UPDATE written_assets wa
       SET content_md = $1, updated_at = NOW()
       FROM projects p
       WHERE wa.project_id = p.id
         AND wa.id = $2
         AND p.user_id = $3
       RETURNING wa.id, wa.project_id, wa.clip_id, wa.platform, wa.content_md, wa.updated_at`,
      [parsed.data.content_md, id, auth.user.id],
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

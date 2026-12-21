import { NextResponse } from "next/server";
import { adminFounderMessageUpdateSchema } from "@clipstack/shared";
import { requireAdminUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import { ensureAppSchema } from "@/lib/schema";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAdminUser(request);
    if (auth.response) return auth.response;

    await ensureAppSchema();
    const { id } = await context.params;
    const body = (await request.json()) as unknown;
    const parsed = adminFounderMessageUpdateSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid message update payload" },
        { status: 400 },
      );
    }

    const updateRes = await pool.query(
      `UPDATE founder_messages
       SET status = $1,
           admin_notes = COALESCE($2, admin_notes)
       WHERE id = $3
       RETURNING *`,
      [parsed.data.status, parsed.data.adminNotes ?? null, id],
    );

    if (!updateRes.rows[0]) {
      return NextResponse.json({ error: "Message not found" }, { status: 404 });
    }

    return NextResponse.json({ message: updateRes.rows[0] });
  } catch (err) {
    console.error("[PATCH /api/admin/messages/[id]]", err);
    return NextResponse.json(
      { error: "Failed to update message" },
      { status: 500 },
    );
  }
}

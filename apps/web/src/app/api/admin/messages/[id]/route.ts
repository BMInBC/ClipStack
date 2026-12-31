import { NextResponse } from "next/server";
import { adminFounderMessageUpdateSchema } from "@clipstack/shared";
import { requireAdminUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAdminUser(request);
    if (auth.response) return auth.response;

    const { id } = await context.params;
    const body = (await request.json()) as unknown;
    const parsed = adminFounderMessageUpdateSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid message update payload" },
        { status: 400 },
      );
    }

    const ref = db.collection(COLLECTIONS.founderMessages).doc(id);
    const snap = await ref.get();
    if (!snap.exists) {
      return NextResponse.json({ error: "Message not found" }, { status: 404 });
    }
    const existing = snap.data() as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    if (parsed.data.status !== undefined) {
      patch.status = parsed.data.status;
    }
    if (parsed.data.adminNotes !== undefined) {
      patch.admin_notes = parsed.data.adminNotes;
    }
    if (parsed.data.publicApproved !== undefined) {
      if (parsed.data.publicApproved === true && existing.public_consent !== true) {
        return NextResponse.json(
          {
            error:
              "Cannot approve for public display because the user did not grant public consent.",
          },
          { status: 400 },
        );
      }
      patch.public_approved = parsed.data.publicApproved;
    }
    if (Object.keys(patch).length === 0) {
      return NextResponse.json({
        message: { id: snap.id, ...existing },
      });
    }
    await ref.update(patch);

    return NextResponse.json({
      message: { id: snap.id, ...existing, ...patch },
    });
  } catch (err) {
    console.error("[PATCH /api/admin/messages/[id]]", err);
    return NextResponse.json(
      { error: "Failed to update message" },
      { status: 500 },
    );
  }
}

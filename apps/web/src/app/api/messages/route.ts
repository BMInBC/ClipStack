import { NextResponse } from "next/server";
import {
  FOUNDER_CONTACT_EMAIL,
  founderMessageCreateSchema,
} from "@clipstack/shared";
import { newId, nowIso } from "@clipstack/shared/firestore";
import { getAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as unknown;
    const parsed = founderMessageCreateSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        {
          error:
            parsed.error.issues[0]?.message ||
            "Please complete all required fields.",
          details: parsed.error.flatten(),
        },
        { status: 400 },
      );
    }

    const { senderName, senderEmail, subject, message, sourcePage, website } =
      parsed.data;

    if (website && website.trim().length > 0) {
      return NextResponse.json(
        { messageId: "ok", founderEmail: FOUNDER_CONTACT_EMAIL },
        { status: 201 },
      );
    }

    const user = await getAuthenticatedUser(request);
    const messageId = newId();
    await db.collection(COLLECTIONS.founderMessages).doc(messageId).set({
      id: messageId,
      user_id: user?.id ?? null,
      sender_name: senderName,
      sender_email: senderEmail.toLowerCase(),
      subject: subject && subject.length > 0 ? subject : null,
      message,
      source_page: sourcePage && sourcePage.length > 0 ? sourcePage : null,
      status: "unread",
      admin_notes: null,
      created_at: nowIso(),
    });

    return NextResponse.json(
      {
        messageId,
        founderEmail: FOUNDER_CONTACT_EMAIL,
      },
      { status: 201 },
    );
  } catch (err) {
    console.error("[POST /api/messages]", err);
    return NextResponse.json(
      { error: "Failed to send message" },
      { status: 500 },
    );
  }
}

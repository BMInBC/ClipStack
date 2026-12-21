import { NextResponse } from "next/server";
import {
  FOUNDER_CONTACT_EMAIL,
  founderMessageCreateSchema,
} from "@clipstack/shared";
import { getAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import { ensureAppSchema } from "@/lib/schema";

export async function POST(request: Request) {
  try {
    await ensureAppSchema();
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

    // Silent spam honeypot drop
    if (website && website.trim().length > 0) {
      return NextResponse.json(
        { messageId: "ok", founderEmail: FOUNDER_CONTACT_EMAIL },
        { status: 201 },
      );
    }

    const user = await getAuthenticatedUser(request);

    const insertRes = await pool.query<{ id: string }>(
      `INSERT INTO founder_messages (
         user_id, sender_name, sender_email, subject, message, source_page
       )
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [
        user?.id ?? null,
        senderName,
        senderEmail.toLowerCase(),
        subject && subject.length > 0 ? subject : null,
        message,
        sourcePage && sourcePage.length > 0 ? sourcePage : null,
      ],
    );

    return NextResponse.json(
      {
        messageId: insertRes.rows[0]!.id,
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

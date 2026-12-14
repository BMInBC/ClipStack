import { NextResponse } from "next/server";
import {
  contentReportCreateSchema,
  getImportConfig,
} from "@clipstack/shared";
import { pool } from "@/lib/db";
import { ensureAppSchema } from "@/lib/schema";

const UUID_PATTERN =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export async function POST(request: Request) {
  try {
    await ensureAppSchema();
    const body = (await request.json()) as unknown;
    const parsed = contentReportCreateSchema.safeParse(body);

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

    const { reporterName, reporterEmail, contentReference, rightsClaim } =
      parsed.data;

    let matchedProjectId: string | null = null;
    let reportedUserId: string | null = null;

    const uuidMatch = contentReference.match(UUID_PATTERN);
    if (uuidMatch?.[0]) {
      const projRes = await pool.query<{ id: string; user_id: string }>(
        "SELECT id, user_id FROM projects WHERE id = $1 LIMIT 1",
        [uuidMatch[0]],
      );
      if (projRes.rows[0]) {
        matchedProjectId = projRes.rows[0].id;
        reportedUserId = projRes.rows[0].user_id;
      }
    }

    if (!matchedProjectId) {
      const urlRes = await pool.query<{ id: string; user_id: string }>(
        "SELECT id, user_id FROM projects WHERE source_url = $1 ORDER BY created_at DESC LIMIT 1",
        [contentReference],
      );
      if (urlRes.rows[0]) {
        matchedProjectId = urlRes.rows[0].id;
        reportedUserId = urlRes.rows[0].user_id;
      }
    }

    const insertRes = await pool.query<{ id: string }>(
      `INSERT INTO content_reports (
         project_id, reported_user_id, reporter_name, reporter_email, content_reference, rights_claim
       )
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [
        matchedProjectId,
        reportedUserId,
        reporterName,
        reporterEmail.toLowerCase(),
        contentReference,
        rightsClaim,
      ],
    );

    const cfg = getImportConfig();
    return NextResponse.json(
      {
        reportId: insertRes.rows[0]!.id,
        contactEmail: cfg.rightsReportEmail,
        matchedProjectId,
      },
      { status: 201 },
    );
  } catch (err) {
    console.error("[POST /api/reports]", err);
    return NextResponse.json(
      { error: "Failed to submit rights report" },
      { status: 500 },
    );
  }
}

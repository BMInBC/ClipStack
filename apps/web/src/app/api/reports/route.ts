import { NextResponse } from "next/server";
import {
  contentReportCreateSchema,
  getImportConfig,
} from "@clipstack/shared";
import { newId, nowIso } from "@clipstack/shared/firestore";
import { COLLECTIONS, db } from "@/lib/db";

const UUID_PATTERN =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export async function POST(request: Request) {
  try {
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
      const snap = await db.collection(COLLECTIONS.projects).doc(uuidMatch[0]).get();
      if (snap.exists) {
        matchedProjectId = snap.id;
        reportedUserId = String(snap.data()?.user_id ?? "") || null;
      }
    }

    if (!matchedProjectId) {
      const urlSnap = await db
        .collection(COLLECTIONS.projects)
        .where("source_url", "==", contentReference)
        .orderBy("created_at", "desc")
        .limit(1)
        .get();
      if (!urlSnap.empty) {
        const doc = urlSnap.docs[0]!;
        matchedProjectId = doc.id;
        reportedUserId = String(doc.data()?.user_id ?? "") || null;
      }
    }

    const reportId = newId();
    await db.collection(COLLECTIONS.contentReports).doc(reportId).set({
      id: reportId,
      project_id: matchedProjectId,
      reported_user_id: reportedUserId,
      reporter_name: reporterName,
      reporter_email: reporterEmail.toLowerCase(),
      content_reference: contentReference,
      rights_claim: rightsClaim,
      status: "open",
      admin_notes: null,
      resolved_by: null,
      resolved_at: null,
      created_at: nowIso(),
    });

    const cfg = getImportConfig();
    return NextResponse.json(
      {
        reportId,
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

import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import { getUserPlanAndCreditSummary } from "@/lib/workspace";

export async function GET(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const summary = await getUserPlanAndCreditSummary(auth.user.id);

    const memberSnap = await db
      .collection(COLLECTIONS.teamMembers)
      .where("user_id", "==", auth.user.id)
      .get();
    const teamIds = memberSnap.docs
      .map((d) => String(d.data().team_id ?? ""))
      .filter(Boolean);

    const queries: Array<Promise<FirebaseFirestore.QuerySnapshot>> = [
      db
        .collection(COLLECTIONS.projects)
        .where("user_id", "==", auth.user.id)
        .get(),
    ];
    for (const tId of teamIds) {
      queries.push(
        db.collection(COLLECTIONS.projects).where("team_id", "==", tId).get(),
      );
    }

    const snaps = await Promise.all(queries);
    const deduped = new Map<string, Record<string, unknown>>();
    for (const snap of snaps) {
      for (const doc of snap.docs) {
        if (!deduped.has(doc.id)) {
          deduped.set(doc.id, { id: doc.id, ...(doc.data() as Record<string, unknown>) });
        }
      }
    }

    const projects = Array.from(deduped.values())
      .sort((a, b) =>
        String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")),
      )
      .slice(0, 50)
      .map((row) => ({
        id: String(row.id),
        user_id: String(row.user_id ?? ""),
        team_id: typeof row.team_id === "string" ? row.team_id : null,
        title: String(row.title ?? ""),
        lens: String(row.lens ?? "auto"),
        custom_prompt: typeof row.custom_prompt === "string" ? row.custom_prompt : null,
        status: String(row.status ?? "uploading"),
        duration_sec:
          row.duration_sec !== null && row.duration_sec !== undefined
            ? Number(row.duration_sec)
            : null,
        width: row.width !== null && row.width !== undefined ? Number(row.width) : null,
        height: row.height !== null && row.height !== undefined ? Number(row.height) : null,
        error_message: typeof row.error_message === "string" ? row.error_message : null,
        progress_percent:
          row.progress_percent !== null &&
          row.progress_percent !== undefined &&
          Number.isFinite(Number(row.progress_percent))
            ? Math.min(100, Math.max(0, Math.round(Number(row.progress_percent))))
            : null,
        progress_label:
          typeof row.progress_label === "string" && row.progress_label.trim()
            ? row.progress_label
            : null,
        analysis_credits_charged: Number(row.analysis_credits_charged ?? 0) || 0,
        created_at: String(row.created_at ?? ""),
        clip_count: Number(row.clip_count ?? 0) || 0,
      }));

    return NextResponse.json({
      projects,
      planSummary: summary,
    });
  } catch (err) {
    console.error("[GET /api/projects]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load projects" },
      { status: 500 },
    );
  }
}

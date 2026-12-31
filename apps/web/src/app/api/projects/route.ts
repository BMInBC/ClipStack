import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import { resolveR2MultipartUploadState } from "@/lib/upload-server";
import {
  getUserRemovedTeamNotice,
  getUserWorkspaceSummaries,
} from "@/lib/workspace";

export async function GET(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const [workspaces, removedTeamNotice] = await Promise.all([
      getUserWorkspaceSummaries(auth.user.id),
      getUserRemovedTeamNotice(auth.user.id).catch(() => null),
    ]);
    const summary = workspaces.personal;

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

    const teamIdSet = new Set(teamIds);
    const snaps = await Promise.all(queries);
    const deduped = new Map<string, Record<string, unknown>>();
    for (const snap of snaps) {
      for (const doc of snap.docs) {
        const data = doc.data() as Record<string, unknown>;
        const projTeamId =
          typeof data.team_id === "string" && data.team_id.trim()
            ? data.team_id
            : null;
        // Team projects belong to the team: exclude team projects for teams the user is no longer in.
        if (projTeamId && !teamIdSet.has(projTeamId)) {
          continue;
        }
        if (!deduped.has(doc.id)) {
          deduped.set(doc.id, { id: doc.id, ...data });
        }
      }
    }

    const sortedRows = Array.from(deduped.values())
      .sort((a, b) =>
        String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")),
      )
      .slice(0, 50);

    const projects = await Promise.all(
      sortedRows.map(async (row) => {
        const status = String(row.status ?? "uploading");
        const fileName =
          typeof row.upload_file_name === "string" && row.upload_file_name.trim()
            ? row.upload_file_name
            : null;
        const fileSize =
          typeof row.upload_file_size === "number" &&
          Number.isFinite(row.upload_file_size)
            ? row.upload_file_size
            : null;
        const fileLastModified =
          typeof row.upload_file_last_modified === "number" &&
          Number.isFinite(row.upload_file_last_modified)
            ? row.upload_file_last_modified
            : null;
        const storedPartSize =
          typeof row.upload_part_size === "number" &&
          Number.isFinite(row.upload_part_size)
            ? row.upload_part_size
            : null;

        let progressPercent =
          row.progress_percent !== null &&
          row.progress_percent !== undefined &&
          Number.isFinite(Number(row.progress_percent))
            ? Math.min(100, Math.max(0, Math.round(Number(row.progress_percent))))
            : null;
        let uploadUploadedParts: number | null = null;
        let uploadTotalParts: number | null = null;
        let uploadSessionExpired = false;
        let hasRightsConfirmation = true;

        if (status === "uploading") {
          const rcSnap = await db
            .collection(COLLECTIONS.rightsConfirmations)
            .where("project_id", "==", String(row.id))
            .limit(1)
            .get()
            .catch(() => null);
          hasRightsConfirmation = rcSnap ? !rcSnap.empty : false;
          const sourceKey =
            typeof row.source_r2_key === "string" && row.source_r2_key
              ? row.source_r2_key
              : null;
          if (sourceKey) {
            try {
              const r2State = await resolveR2MultipartUploadState({
                sourceKey,
                storedUploadId:
                  typeof row.upload_id === "string" ? row.upload_id : null,
                fileSizeBytes: fileSize,
                storedPartSize,
              });
              uploadUploadedParts = r2State.uploadedPartsCount;
              uploadTotalParts = r2State.totalParts;
              uploadSessionExpired = r2State.expired;
              if (r2State.percent !== null) {
                progressPercent = r2State.percent;
              }
            } catch {
              // Non-fatal: fall back to stored Firestore metadata
            }
          } else {
            uploadSessionExpired = true;
          }
        }

        return {
          id: String(row.id),
          user_id: String(row.user_id ?? ""),
          team_id: typeof row.team_id === "string" ? row.team_id : null,
          title: String(row.title ?? ""),
          lens: String(row.lens ?? "auto"),
          custom_prompt:
            typeof row.custom_prompt === "string" ? row.custom_prompt : null,
          status,
          duration_sec:
            row.duration_sec !== null && row.duration_sec !== undefined
              ? Number(row.duration_sec)
              : null,
          width:
            row.width !== null && row.width !== undefined
              ? Number(row.width)
              : null,
          height:
            row.height !== null && row.height !== undefined
              ? Number(row.height)
              : null,
          error_message:
            typeof row.error_message === "string" ? row.error_message : null,
          progress_percent: progressPercent,
          progress_label:
            typeof row.progress_label === "string" && row.progress_label.trim()
              ? row.progress_label
              : null,
          upload_file_name: fileName,
          upload_file_size: fileSize,
          upload_file_last_modified: fileLastModified,
          upload_part_size: storedPartSize,
          upload_uploaded_parts: uploadUploadedParts,
          upload_total_parts: uploadTotalParts,
          upload_session_expired: uploadSessionExpired,
          has_rights_confirmation: hasRightsConfirmation,
          analysis_credits_charged: Number(row.analysis_credits_charged ?? 0) || 0,
          created_at: String(row.created_at ?? ""),
          clip_count: Number(row.clip_count ?? 0) || 0,
        };
      }),
    );

    return NextResponse.json({
      projects,
      planSummary: summary,
      personalPlanSummary: workspaces.personal,
      teamPlanSummary: workspaces.team,
      removedTeamNotice,
    });
  } catch (err) {
    console.error("[GET /api/projects]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load projects" },
      { status: 500 },
    );
  }
}

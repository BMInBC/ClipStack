import { NextResponse } from "next/server";
import {
  adminProjectRemoveSchema,
  getImportConfig,
  shouldFlagRepeatInfringer,
} from "@clipstack/shared";
import { deleteObjectsFromS3 } from "@clipstack/shared/storage";
import { requireAdminUser } from "@/lib/auth";
import { pool } from "@/lib/db";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAdminUser(request);
    if (auth.response) return auth.response;

    const { id: projectId } = await context.params;
    const rawBody = await request.json().catch(() => ({}));
    const parsed = adminProjectRemoveSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid removal request payload" },
        { status: 400 },
      );
    }

    const { reportId, reason, markValidInfringement } = parsed.data;

    const projRes = await pool.query<{
      id: string;
      user_id: string;
      title: string;
      source_r2_key: string | null;
      proxy_r2_key: string | null;
      audio_r2_key: string | null;
    }>(
      `SELECT id, user_id, title, source_r2_key, proxy_r2_key, audio_r2_key
       FROM projects
       WHERE id = $1
       LIMIT 1`,
      [projectId],
    );

    const project = projRes.rows[0];
    if (!project) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    const clipsRes = await pool.query<{
      output_r2_key: string | null;
      srt_r2_key: string | null;
    }>(
      "SELECT output_r2_key, srt_r2_key FROM clips WHERE project_id = $1",
      [projectId],
    );

    const keysToDelete: Array<string | null> = [
      project.source_r2_key,
      project.proxy_r2_key,
      project.audio_r2_key,
      ...clipsRes.rows.flatMap((c) => [c.output_r2_key, c.srt_r2_key]),
    ];

    const deletedObjects = await deleteObjectsFromS3(keysToDelete);

    if (reportId) {
      await pool.query(
        `UPDATE content_reports
         SET status = 'valid_removed',
             admin_notes = COALESCE($1, admin_notes),
             resolved_by = $2,
             resolved_at = NOW()
         WHERE id = $3`,
        [reason ?? null, auth.user.id, reportId],
      );
    }

    await pool.query("DELETE FROM projects WHERE id = $1", [projectId]);

    let updatedUser: {
      id: string;
      valid_infringement_count: number;
      repeat_infringer_flagged_at: string | null;
    } | null = null;

    if (markValidInfringement) {
      const cfg = getImportConfig();
      const userRes = await pool.query<{
        id: string;
        valid_infringement_count: number;
        repeat_infringer_flagged_at: string | null;
      }>(
        `UPDATE users
         SET valid_infringement_count = valid_infringement_count + 1
         WHERE id = $1
         RETURNING id, valid_infringement_count, repeat_infringer_flagged_at`,
        [project.user_id],
      );
      const row = userRes.rows[0];
      if (row) {
        if (
          shouldFlagRepeatInfringer(
            row.valid_infringement_count,
            cfg.repeatInfringerThreshold,
          ) &&
          !row.repeat_infringer_flagged_at
        ) {
          const flaggedRes = await pool.query<{
            id: string;
            valid_infringement_count: number;
            repeat_infringer_flagged_at: string | null;
          }>(
            `UPDATE users
             SET repeat_infringer_flagged_at = NOW()
             WHERE id = $1
             RETURNING id, valid_infringement_count, repeat_infringer_flagged_at`,
            [project.user_id],
          );
          updatedUser = flaggedRes.rows[0] ?? row;
        } else {
          updatedUser = row;
        }
      }
    }

    return NextResponse.json({
      removedProjectId: projectId,
      deletedObjects,
      ownerModeration: updatedUser,
    });
  } catch (err) {
    console.error("[POST /api/admin/projects/[id]/remove]", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Failed to remove project and source files",
      },
      { status: 500 },
    );
  }
}

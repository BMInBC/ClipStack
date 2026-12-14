import {
  type CleanupExpiredMediaJobPayload,
  getPlanConfig,
  isAdminEmail,
} from "@clipstack/shared";
import { deleteObjectsFromS3 } from "@clipstack/shared/storage";
import { ensureWorkerSchema, pool } from "../db.js";

export interface CleanupExpiredMediaResult {
  retentionDays: number;
  dryRun: boolean;
  scannedProjects: number;
  purgedProjects: number;
  deletedObjects: number;
  failedProjects: number;
}

interface ExpiredHistoryProjectRow {
  id: string;
  title: string;
  source_r2_key: string | null;
  proxy_r2_key: string | null;
  audio_r2_key: string | null;
  owner_email: string;
  billing_owner_email: string;
}

let schemaEnsured = false;

/**
 * Ensures existing databases have retention schema columns and indexes.
 */
export async function ensureRetentionSchema(): Promise<void> {
  if (schemaEnsured) return;
  await ensureWorkerSchema();
  await pool.query(`
    ALTER TABLE projects
      ALTER COLUMN source_r2_key DROP NOT NULL;
  `);
  await pool.query(`
    ALTER TABLE projects
      ADD COLUMN IF NOT EXISTS media_purged_at TIMESTAMPTZ;
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_projects_media_retention
      ON projects(created_at)
      WHERE media_purged_at IS NULL
        AND (source_r2_key IS NOT NULL OR proxy_r2_key IS NOT NULL);
  `);
  schemaEnsured = true;
}

export function resolveRetentionDays(override?: number): number {
  const defaultFreeRetentionDays =
    getPlanConfig("free").mediaRetentionDays ?? 30;
  const raw =
    override ??
    Number.parseInt(
      process.env.FREE_MEDIA_RETENTION_DAYS ||
        String(defaultFreeRetentionDays),
      10,
    );
  if (!Number.isFinite(raw) || raw < 1) {
    return defaultFreeRetentionDays;
  }
  return Math.floor(raw);
}

/**
 * Automatically deletes expired Free-tier projects and all of their S3/R2
 * assets (source, proxy, audio, rendered clips, and SRTs) older than
 * `retentionDays` (default: 30 days) so Free users' history clears automatically.
 * Audit records (credit_ledger, rights_confirmations) remain preserved via ON DELETE SET NULL.
 */
export async function processCleanupExpiredMediaJob(
  payload: CleanupExpiredMediaJobPayload = {},
): Promise<CleanupExpiredMediaResult> {
  await ensureRetentionSchema();

  const retentionDays = resolveRetentionDays(payload.retentionDays);
  const batchSize = Math.min(
    500,
    Math.max(1, Math.floor(payload.batchSize ?? 100)),
  );
  const dryRun = Boolean(payload.dryRun);

  let scannedProjects = 0;
  let purgedProjects = 0;
  let deletedObjects = 0;
  let failedProjects = 0;
  const skippedProjectIds: string[] = [];

  while (true) {
    const res = await pool.query<ExpiredHistoryProjectRow>(
      `SELECT p.id,
              p.title,
              p.source_r2_key,
              p.proxy_r2_key,
              p.audio_r2_key,
              u.email AS owner_email,
              COALESCE(t_owner.email, u.email) AS billing_owner_email
       FROM projects p
       JOIN users u ON u.id = p.user_id
       LEFT JOIN teams t ON t.id = p.team_id
       LEFT JOIN users t_owner ON t_owner.id = t.owner_user_id
       WHERE COALESCE(t_owner.plan_tier, u.plan_tier) = 'free'
         AND p.created_at < NOW() - ($1::int * INTERVAL '1 day')
         AND p.status NOT IN ('uploading', 'ingesting', 'transcribing', 'analyzing')
         AND NOT EXISTS (
           SELECT 1
           FROM clips c
           WHERE c.project_id = p.id
             AND c.status IN ('queued', 'rendering')
         )
         AND NOT (p.id = ANY($3::uuid[]))
       ORDER BY p.created_at ASC
       LIMIT $2`,
      [retentionDays, batchSize, skippedProjectIds],
    );

    if (res.rows.length === 0) {
      break;
    }

    const eligibleRows = res.rows.filter((row) => {
      if (isAdminEmail(row.owner_email) || isAdminEmail(row.billing_owner_email)) {
        skippedProjectIds.push(row.id);
        return false;
      }
      return true;
    });

    scannedProjects += eligibleRows.length;

    if (dryRun) {
      for (const row of eligibleRows) {
        const clipsRes = await pool.query<{
          output_r2_key: string | null;
          srt_r2_key: string | null;
        }>("SELECT output_r2_key, srt_r2_key FROM clips WHERE project_id = $1", [
          row.id,
        ]);
        const keys = [
          row.source_r2_key,
          row.proxy_r2_key,
          row.audio_r2_key,
          ...clipsRes.rows.flatMap((c) => [c.output_r2_key, c.srt_r2_key]),
        ].filter((k): k is string => Boolean(k && k.trim()));
        console.log(
          `[cleanup-media:dry-run] Would auto-clear Free project "${row.title}" (${row.id}) and delete ${keys.length} S3 object(s)`,
        );
      }
      break;
    }

    let purgedInBatch = 0;

    for (const row of eligibleRows) {
      try {
        const clipsRes = await pool.query<{
          output_r2_key: string | null;
          srt_r2_key: string | null;
        }>("SELECT output_r2_key, srt_r2_key FROM clips WHERE project_id = $1", [
          row.id,
        ]);

        const keysToDelete: Array<string | null> = [
          row.source_r2_key,
          row.proxy_r2_key,
          row.audio_r2_key,
          ...clipsRes.rows.flatMap((c) => [c.output_r2_key, c.srt_r2_key]),
        ];

        const removedCount = await deleteObjectsFromS3(keysToDelete);

        await pool.query("DELETE FROM projects WHERE id = $1", [row.id]);

        deletedObjects += removedCount;
        purgedProjects += 1;
        purgedInBatch += 1;
      } catch (err) {
        failedProjects += 1;
        skippedProjectIds.push(row.id);
        console.error(
          `[cleanup-media] Failed to auto-clear Free project ${row.id}:`,
          err instanceof Error ? err.message : err,
        );
      }
    }

    if (res.rows.length < batchSize || (eligibleRows.length > 0 && purgedInBatch === 0)) {
      break;
    }
  }

  console.log(
    `[cleanup-media] Sweep complete (retentionDays=${retentionDays}, dryRun=${dryRun}): scanned=${scannedProjects}, cleared=${purgedProjects}, deletedObjects=${deletedObjects}, failed=${failedProjects}`,
  );

  return {
    retentionDays,
    dryRun,
    scannedProjects,
    purgedProjects,
    deletedObjects,
    failedProjects,
  };
}

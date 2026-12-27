/**
 * One-time Neon Postgres -> Firebase Firestore + R2 JSON blob migration script.
 *
 * Run once Neon transfer quota resets (or with a local pg_dump restored locally):
 *   DATABASE_URL=postgres://... \
 *   FIREBASE_PROJECT_ID=... FIREBASE_CLIENT_EMAIL=... FIREBASE_PRIVATE_KEY=... \
 *   S3_ENDPOINT=... S3_REGION=... S3_BUCKET=... S3_ACCESS_KEY_ID=... S3_SECRET_ACCESS_KEY=... \
 *   node scripts/migrate-neon-to-firestore.mjs
 *
 * Safe to re-run: preserves exact UUID document IDs and uses `set(..., { merge: true })`.
 */
import pg from "pg";
import {
  COLLECTIONS,
  creditCounterKey,
  getDb,
  normalizeDocId,
  nowIso,
} from "../packages/shared/dist/firestore.js";
import {
  editTimelineBlobKey,
  faceTrackBlobKey,
  putJsonToS3,
  transcriptBlobKey,
} from "../packages/shared/dist/storage.js";

const { Pool } = pg;
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("Set DATABASE_URL pointing to your Postgres/Neon database.");
  process.exit(1);
}

const pool = new Pool({ connectionString: databaseUrl, max: 2 });
const db = getDb();

function toIso(val) {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

async function writeBatchDocs(colName, items) {
  const BATCH_SIZE = 350;
  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    const batch = db.batch();
    for (const item of items.slice(i, i + BATCH_SIZE)) {
      batch.set(db.collection(colName).doc(item.id), item.data, { merge: true });
    }
    await batch.commit();
  }
  console.log(`Migrated ${items.length} doc(s) -> ${colName}`);
}

async function main() {
  const usersRes = await pool.query("SELECT * FROM users");
  await writeBatchDocs(
    COLLECTIONS.users,
    usersRes.rows.map((u) => ({
      id: u.id,
      data: {
        ...u,
        current_period_end: toIso(u.current_period_end),
        repeat_infringer_flagged_at: toIso(u.repeat_infringer_flagged_at),
        suspended_at: toIso(u.suspended_at),
        created_at: toIso(u.created_at) ?? nowIso(),
      },
    })),
  );

  const teamsRes = await pool.query("SELECT * FROM teams");
  await writeBatchDocs(
    COLLECTIONS.teams,
    teamsRes.rows.map((t) => ({
      id: t.id,
      data: { ...t, created_at: toIso(t.created_at) ?? nowIso() },
    })),
  );

  const membersRes = await pool.query("SELECT * FROM team_members");
  await writeBatchDocs(
    COLLECTIONS.teamMembers,
    membersRes.rows.map((m) => ({
      id: m.id,
      data: { ...m, created_at: toIso(m.created_at) ?? nowIso() },
    })),
  );

  const invitesRes = await pool.query("SELECT * FROM team_invites");
  await writeBatchDocs(
    COLLECTIONS.teamInvites,
    invitesRes.rows.map((i) => ({
      id: i.id,
      data: { ...i, created_at: toIso(i.created_at) ?? nowIso() },
    })),
  );

  const clipCountsRes = await pool.query(
    "SELECT project_id, COUNT(*)::int AS cnt FROM clips GROUP BY project_id",
  );
  const clipCountMap = new Map(clipCountsRes.rows.map((r) => [r.project_id, r.cnt]));

  const projectsRes = await pool.query("SELECT * FROM projects");
  const projectDocs = [];
  for (const p of projectsRes.rows) {
    let faceTrackKey = null;
    if (Array.isArray(p.face_track) && p.face_track.length > 0) {
      faceTrackKey = faceTrackBlobKey(p.id);
      await putJsonToS3(faceTrackKey, p.face_track);
    }
    let editTimelineKey = null;
    if (p.edit_timeline && typeof p.edit_timeline === "object") {
      editTimelineKey = editTimelineBlobKey(p.id);
      await putJsonToS3(editTimelineKey, p.edit_timeline);
    }
    const { face_track: _ft, edit_timeline: _et, ...rest } = p;
    projectDocs.push({
      id: p.id,
      data: {
        ...rest,
        duration_sec: p.duration_sec !== null ? Number(p.duration_sec) : null,
        fps: p.fps !== null ? Number(p.fps) : 30,
        face_track_r2_key: faceTrackKey,
        edit_timeline_r2_key: editTimelineKey,
        clip_count: clipCountMap.get(p.id) ?? 0,
        analysis_charged_at: toIso(p.analysis_charged_at),
        media_purged_at: toIso(p.media_purged_at),
        stage_started_at: toIso(p.stage_started_at),
        updated_at: toIso(p.updated_at) ?? nowIso(),
        created_at: toIso(p.created_at) ?? nowIso(),
      },
    });
  }
  await writeBatchDocs(COLLECTIONS.projects, projectDocs);

  const transcriptsRes = await pool.query("SELECT * FROM transcripts");
  const transcriptDocs = [];
  for (const t of transcriptsRes.rows) {
    const words = Array.isArray(t.words) ? t.words : [];
    const wordsKey = transcriptBlobKey(t.project_id);
    await putJsonToS3(wordsKey, { full_text: t.full_text ?? "", words });
    const lastEndSec = words.length > 0 ? Number(words[words.length - 1]?.e ?? 0) : 0;
    transcriptDocs.push({
      id: t.project_id,
      data: {
        id: t.project_id,
        project_id: t.project_id,
        language: t.language ?? "en",
        timing_granularity: t.timing_granularity ?? "word",
        words_r2_key: wordsKey,
        word_count: words.length,
        last_end_sec: Number.isFinite(lastEndSec) ? lastEndSec : 0,
        updated_at: nowIso(),
      },
    });
  }
  await writeBatchDocs(COLLECTIONS.transcripts, transcriptDocs);

  const clipsRes = await pool.query("SELECT * FROM clips");
  await writeBatchDocs(
    COLLECTIONS.clips,
    clipsRes.rows.map((c) => ({
      id: c.id,
      data: {
        ...c,
        start_sec: Number(c.start_sec),
        end_sec: Number(c.end_sec),
        created_at: toIso(c.created_at) ?? nowIso(),
      },
    })),
  );

  const ledgerRes = await pool.query("SELECT * FROM credit_ledger");
  const counterTotals = new Map();
  await writeBatchDocs(
    COLLECTIONS.creditLedger,
    ledgerRes.rows.map((l) => {
      const amount = Number(l.amount ?? 0);
      if (Number.isFinite(amount) && (amount < 0 || l.reason === "analysis_refund")) {
        const delta = -amount;
        if (l.team_id) {
          const pk = creditCounterKey({ kind: "team", teamId: l.team_id, periodKey: l.period_key });
          counterTotals.set(pk, (counterTotals.get(pk) ?? 0) + delta);
          const mk = creditCounterKey({
            kind: "team_member",
            teamId: l.team_id,
            userId: l.user_id,
            periodKey: l.period_key,
          });
          counterTotals.set(mk, (counterTotals.get(mk) ?? 0) + delta);
        } else {
          const uk = creditCounterKey({ kind: "user", userId: l.user_id, periodKey: l.period_key });
          counterTotals.set(uk, (counterTotals.get(uk) ?? 0) + delta);
        }
      }
      return {
        id: l.id,
        data: { ...l, created_at: toIso(l.created_at) ?? nowIso() },
      };
    }),
  );
  await writeBatchDocs(
    COLLECTIONS.creditUsageCounters,
    Array.from(counterTotals.entries()).map(([id, used]) => ({
      id,
      data: { used: Math.max(0, used), updated_at: nowIso() },
    })),
  );

  for (const [table, col] of [
    ["pipeline_stage_timings", COLLECTIONS.pipelineStageTimings],
    ["export_events", COLLECTIONS.exportEvents],
    ["written_assets", COLLECTIONS.writtenAssets],
    ["rights_confirmations", COLLECTIONS.rightsConfirmations],
    ["content_reports", COLLECTIONS.contentReports],
    ["founder_messages", COLLECTIONS.founderMessages],
  ]) {
    try {
      const r = await pool.query(`SELECT * FROM ${table}`);
      await writeBatchDocs(
        col,
        r.rows.map((row) => ({
          id: row.id,
          data: {
            ...row,
            ...(row.video_duration_sec !== undefined
              ? {
                  video_duration_sec:
                    row.video_duration_sec !== null
                      ? Number(row.video_duration_sec)
                      : null,
                }
              : {}),
            ...(row.created_at !== undefined
              ? { created_at: toIso(row.created_at) ?? nowIso() }
              : {}),
            ...(row.updated_at !== undefined
              ? { updated_at: toIso(row.updated_at) ?? nowIso() }
              : {}),
            ...(row.resolved_at !== undefined
              ? { resolved_at: toIso(row.resolved_at) }
              : {}),
          },
        })),
      );
    } catch (err) {
      console.warn(`Skipping ${table}:`, err.message);
    }
  }

  const billingRes = await pool.query("SELECT * FROM billing_events");
  await writeBatchDocs(
    COLLECTIONS.billingEvents,
    billingRes.rows.map((b) => {
      const id = normalizeDocId(b.event_key);
      return {
        id,
        data: { ...b, id, created_at: toIso(b.created_at) ?? nowIso() },
      };
    }),
  );

  console.log("Migration complete!");
}

main()
  .catch((err) => {
    console.error("Migration failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });

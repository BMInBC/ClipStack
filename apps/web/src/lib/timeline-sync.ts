import {
  buildProjectEditTimeline,
  type ClipEditData,
  type ClipSegment,
  type EditTimeline,
  type LayoutMode,
  type WordToken,
} from "@clipstack/shared";
import { pool } from "@/lib/db";

export async function syncWebProjectEditTimeline(
  projectId: string,
): Promise<EditTimeline | null> {
  const projRes = await pool.query<{
    source_r2_key: string | null;
    proxy_r2_key: string | null;
    fps: string | null;
    duration_sec: string | null;
    width: number | null;
    height: number | null;
  }>(
    `SELECT source_r2_key, proxy_r2_key, fps, duration_sec, width, height
     FROM projects
     WHERE id = $1`,
    [projectId],
  );
  const proj = projRes.rows[0];
  if (!proj) return null;

  const [transcriptRes, clipsRes] = await Promise.all([
    pool.query<{ words: WordToken[] }>(
      "SELECT words FROM transcripts WHERE project_id = $1",
      [projectId],
    ),
    pool.query<{
      id: string;
      title: string;
      start_sec: string;
      end_sec: string;
      segments: ClipSegment[];
      layout_mode: LayoutMode;
      crop_config: { xOffsetRatio?: number; autoTrack?: boolean } | null;
      caption_preset: string;
      edit_data: Partial<ClipEditData> | null;
    }>(
      `SELECT id, title, start_sec, end_sec, segments, layout_mode, crop_config, caption_preset, edit_data
       FROM clips
       WHERE project_id = $1
       ORDER BY start_sec ASC`,
      [projectId],
    ),
  ]);

  const timeline = buildProjectEditTimeline({
    source: {
      original: proj.source_r2_key,
      proxy: proj.proxy_r2_key,
      fps: Number.parseFloat(proj.fps ?? "30") || 30,
      durationSec: Number.parseFloat(proj.duration_sec ?? "0") || 0,
      width: proj.width ?? 1920,
      height: proj.height ?? 1080,
    },
    words: Array.isArray(transcriptRes.rows[0]?.words)
      ? transcriptRes.rows[0]!.words
      : [],
    clips: clipsRes.rows.map((c) => ({
      id: c.id,
      title: c.title,
      start_sec: Number(c.start_sec),
      end_sec: Number(c.end_sec),
      segments: Array.isArray(c.segments) ? c.segments : [],
      layout_mode: c.layout_mode,
      crop_config: c.crop_config,
      caption_preset: c.caption_preset,
      edit_data: c.edit_data,
    })),
  });

  await pool.query(
    "UPDATE projects SET edit_timeline = $1::jsonb WHERE id = $2",
    [JSON.stringify(timeline), projectId],
  );

  return timeline;
}

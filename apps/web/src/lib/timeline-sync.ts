import {
  buildProjectEditTimeline,
  type ClipEditData,
  type ClipSegment,
  type EditTimeline,
  type LayoutMode,
  type WordToken,
} from "@clipstack/shared";
import { COLLECTIONS, nowIso } from "@clipstack/shared/firestore";
import {
  editTimelineBlobKey,
  getJsonFromS3,
  putJsonToS3,
} from "@clipstack/shared/storage";
import { db } from "@/lib/db";

export async function syncWebProjectEditTimeline(
  projectId: string,
): Promise<EditTimeline | null> {
  const projSnap = await db.collection(COLLECTIONS.projects).doc(projectId).get();
  if (!projSnap.exists) return null;
  const proj = projSnap.data() as Record<string, unknown>;

  const [transcriptSnap, clipsSnap] = await Promise.all([
    db.collection(COLLECTIONS.transcripts).doc(projectId).get(),
    db
      .collection(COLLECTIONS.clips)
      .where("project_id", "==", projectId)
      .get(),
  ]);

  const wordsKey = transcriptSnap.data()?.words_r2_key as string | undefined;
  const blob = await getJsonFromS3<{ words?: WordToken[] }>(wordsKey);
  const words = Array.isArray(blob?.words) ? blob.words : [];

  const sortedClips = clipsSnap.docs
    .map((d): Record<string, unknown> => ({ id: d.id, ...(d.data() as Record<string, unknown>) }))
    .sort((a, b) => Number(a.start_sec ?? 0) - Number(b.start_sec ?? 0));

  const timeline = buildProjectEditTimeline({
    source: {
      original: (proj.source_r2_key as string | null | undefined) ?? null,
      proxy: (proj.proxy_r2_key as string | null | undefined) ?? null,
      fps: Number.parseFloat(String(proj.fps ?? "30")) || 30,
      durationSec: Number.parseFloat(String(proj.duration_sec ?? "0")) || 0,
      width: Number(proj.width ?? 1920) || 1920,
      height: Number(proj.height ?? 1080) || 1080,
    },
    words,
    clips: sortedClips.map((c) => ({
      id: String(c.id),
      title: String(c.title ?? ""),
      start_sec: Number(c.start_sec ?? 0),
      end_sec: Number(c.end_sec ?? 0),
      segments: Array.isArray(c.segments) ? (c.segments as ClipSegment[]) : [],
      layout_mode: (c.layout_mode as LayoutMode) || "crop_9_16",
      crop_config: (c.crop_config as { xOffsetRatio?: number; autoTrack?: boolean } | null) ?? null,
      caption_preset: String(c.caption_preset ?? "karaoke_lime"),
      edit_data: (c.edit_data as Partial<ClipEditData> | null) ?? null,
    })),
  });

  const timelineKey = editTimelineBlobKey(projectId);
  await putJsonToS3(timelineKey, timeline);
  await db.collection(COLLECTIONS.projects).doc(projectId).update({
    edit_timeline_r2_key: timelineKey,
    clip_count: sortedClips.length,
    updated_at: nowIso(),
  });

  return timeline;
}

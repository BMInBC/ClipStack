import { NextResponse } from "next/server";
import {
  normalizeClipSegments,
  transcriptUpdateSchema,
  type ClipSegment,
  type WordToken,
} from "@clipstack/shared";
import { nowIso } from "@clipstack/shared/firestore";
import {
  getJsonFromS3,
  putJsonToS3,
  transcriptBlobKey,
} from "@clipstack/shared/storage";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import { syncWebProjectEditTimeline } from "@/lib/timeline-sync";
import {
  requireProjectRole,
  resolveProjectAccess,
} from "@/lib/workspace";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const { id } = await context.params;
    const body = (await request.json()) as unknown;
    const parsed = transcriptUpdateSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid transcript update payload",
          details: parsed.error.flatten(),
        },
        { status: 400 },
      );
    }

    const cleanedWords = parsed.data.words
      .map((token) => {
        const s = Number(token.s.toFixed(3));
        const e = Number(Math.max(s + 0.02, token.e).toFixed(3));
        return {
          w: token.w.trim(),
          s,
          e,
          startMs: token.startMs ?? Math.round(s * 1000),
          endMs: token.endMs ?? Math.round(e * 1000),
          ...(token.speakerId !== undefined ? { speakerId: token.speakerId } : {}),
          ...(token.confidence !== undefined ? { confidence: token.confidence } : {}),
          ...(token.granularity !== undefined ? { granularity: token.granularity } : {}),
        };
      })
      .filter((token) => token.w.length > 0);

    if (cleanedWords.length === 0) {
      return NextResponse.json(
        { error: "Transcript must retain at least one word" },
        { status: 400 },
      );
    }

    const fullText = cleanedWords.map((t) => t.w).join(" ");

    const access = await resolveProjectAccess(auth.user.id, id);
    if (!access) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const roleErr = requireProjectRole(access.role, ["owner", "editor"]);
    if (roleErr) return roleErr;

    const tRef = db.collection(COLLECTIONS.transcripts).doc(id);
    const tSnap = await tRef.get();
    if (!tSnap.exists) {
      return NextResponse.json(
        { error: "Transcript not found for project" },
        { status: 404 },
      );
    }

    const existingKey = tSnap.data()?.words_r2_key as string | undefined;
    const wordsKey = existingKey || transcriptBlobKey(id);
    const prevBlob = existingKey
      ? await getJsonFromS3<{ words?: WordToken[] }>(existingKey).catch(() => null)
      : null;
    const prevWords = Array.isArray(prevBlob?.words) ? prevBlob.words : [];

    // Find time spans whose caption wording or timing changed
    const changedSpans: Array<{ start: number; end: number }> = [];
    const maxLen = Math.max(prevWords.length, cleanedWords.length);
    for (let i = 0; i < maxLen; i++) {
      const p = prevWords[i];
      const n = cleanedWords[i];
      if (
        !p ||
        !n ||
        p.w.trim() !== n.w.trim() ||
        Math.round(p.s * 1000) !== Math.round(n.s * 1000) ||
        Math.round(p.e * 1000) !== Math.round(n.e * 1000)
      ) {
        const s = Math.min(p?.s ?? n!.s, n?.s ?? p!.s);
        const e = Math.max(p?.e ?? n!.e, n?.e ?? p!.e);
        changedSpans.push({ start: Math.max(0, s - 0.15), end: e + 0.15 });
      }
    }

    await putJsonToS3(wordsKey, { full_text: fullText, words: cleanedWords });

    const lastEndSec = cleanedWords[cleanedWords.length - 1]!.e;
    await tRef.update({
      words_r2_key: wordsKey,
      word_count: cleanedWords.length,
      last_end_sec: lastEndSec,
      updated_at: nowIso(),
    });

    // Mark exported clips whose segments overlap any edited caption text as needing Re-export
    const editedClipIds: string[] = [];
    if (changedSpans.length > 0) {
      const clipsSnap = await db
        .collection(COLLECTIONS.clips)
        .where("project_id", "==", id)
        .get();
      const batch = db.batch();
      for (const doc of clipsSnap.docs) {
        const c = doc.data() as Record<string, unknown>;
        if (!c.output_r2_key) continue;
        const segs = normalizeClipSegments(
          Number(c.start_sec ?? 0),
          Number(c.end_sec ?? 0),
          Array.isArray(c.segments) ? (c.segments as ClipSegment[]) : null,
        );
        const overlaps = segs.some((seg) =>
          changedSpans.some(
            (span) => span.end >= seg.start_sec && span.start <= seg.end_sec,
          ),
        );
        if (overlaps) {
          batch.update(doc.ref, { edited_since_export: true });
          editedClipIds.push(doc.id);
        }
      }
      if (editedClipIds.length > 0) {
        await batch.commit();
      }
    }

    await syncWebProjectEditTimeline(id);

    return NextResponse.json({
      words: cleanedWords,
      full_text: fullText,
      ...(editedClipIds.length > 0 ? { edited_clip_ids: editedClipIds } : {}),
    });
  } catch (err) {
    console.error("[PATCH /api/projects/[id]/transcript]", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : "Failed to update transcript",
      },
      { status: 500 },
    );
  }
}

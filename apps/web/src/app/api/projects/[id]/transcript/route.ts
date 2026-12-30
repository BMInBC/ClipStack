import { NextResponse } from "next/server";
import {
  normalizeClipSegments,
  remapClipSegmentsForWordEdit,
  transcriptUpdateSchema,
  type ClipEditData,
  type ClipSegment,
  type WordToken,
} from "@clipstack/shared";
import { nowIso, withFirestoreRetry } from "@clipstack/shared/firestore";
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

    const cleanedWords: WordToken[] = parsed.data.words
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
          ...(token.hidden === true ? { hidden: true } : {}),
        };
      })
      .filter((token) => token.w.length > 0);

    if (cleanedWords.length === 0) {
      return NextResponse.json(
        { error: "Transcript must retain at least one word" },
        { status: 400 },
      );
    }

    const fullText = cleanedWords
      .filter((t) => !t.hidden)
      .map((t) => t.w)
      .join(" ");

    const access = await resolveProjectAccess(auth.user.id, id);
    if (!access) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const roleErr = requireProjectRole(access.role, ["owner", "editor"]);
    if (roleErr) return roleErr;

    const tRef = db.collection(COLLECTIONS.transcripts).doc(id);
    const tSnap = await withFirestoreRetry(() => tRef.get(), {
      label: `transcript:get:${id}`,
    });
    if (!tSnap.exists) {
      return NextResponse.json(
        { error: "Transcript not found for project" },
        { status: 404 },
      );
    }

    const currentUpdatedAt =
      typeof tSnap.data()?.updated_at === "string"
        ? (tSnap.data()?.updated_at as string)
        : null;
    const expectedUpdatedAt = parsed.data.expected_updated_at ?? null;
    if (
      expectedUpdatedAt &&
      currentUpdatedAt &&
      expectedUpdatedAt !== currentUpdatedAt
    ) {
      return NextResponse.json(
        {
          code: "TRANSCRIPT_CONFLICT",
          error:
            "The transcript was updated in another tab or by a teammate. Reloading the latest version so newer edits aren't lost.",
          latest_updated_at: currentUpdatedAt,
        },
        { status: 409 },
      );
    }

    const existingKey = tSnap.data()?.words_r2_key as string | undefined;
    const wordsKey = existingKey || transcriptBlobKey(id);
    const prevBlob = existingKey
      ? await getJsonFromS3<{ words?: WordToken[] }>(existingKey).catch(() => null)
      : null;
    const prevWords = Array.isArray(prevBlob?.words) ? prevBlob.words : [];

    // Find time spans whose caption wording, timing, or hidden state changed
    const changedSpans: Array<{ start: number; end: number }> = [];
    const maxLen = Math.max(prevWords.length, cleanedWords.length);
    for (let i = 0; i < maxLen; i++) {
      const p = prevWords[i];
      const n = cleanedWords[i];
      if (
        !p ||
        !n ||
        p.w.trim() !== n.w.trim() ||
        Boolean(p.hidden) !== Boolean(n.hidden) ||
        Math.round(p.s * 1000) !== Math.round(n.s * 1000) ||
        Math.round(p.e * 1000) !== Math.round(n.e * 1000)
      ) {
        const s = Math.min(p?.s ?? n!.s, n?.s ?? p!.s);
        const e = Math.max(p?.e ?? n!.e, n?.e ?? p!.e);
        changedSpans.push({ start: Math.max(0, s - 0.15), end: e + 0.15 });
      }
    }

    await putJsonToS3(wordsKey, { full_text: fullText, words: cleanedWords });

    const nextUpdatedAt = nowIso();
    const lastEndSec = cleanedWords[cleanedWords.length - 1]!.e;
    await withFirestoreRetry(
      () =>
        tRef.update({
          words_r2_key: wordsKey,
          word_count: cleanedWords.length,
          last_end_sec: lastEndSec,
          updated_at: nextUpdatedAt,
        }),
      { label: `transcript:update:${id}` },
    );

    const editOp = parsed.data.edit_op;
    const editedClipIds: string[] = [];
    const updatedClips: Array<{
      id: string;
      start_sec: number;
      end_sec: number;
      segments: ClipSegment[];
      edited_since_export?: boolean;
    }> = [];

    if (changedSpans.length > 0 || editOp) {
      const clipsSnap = await withFirestoreRetry(
        () =>
          db
            .collection(COLLECTIONS.clips)
            .where("project_id", "==", id)
            .get(),
        { label: `transcript:clips:${id}` },
      );
      const batch = db.batch();
      let batchOps = 0;

      for (const doc of clipsSnap.docs) {
        const c = doc.data() as Record<string, unknown>;
        const segs = normalizeClipSegments(
          Number(c.start_sec ?? 0),
          Number(c.end_sec ?? 0),
          Array.isArray(c.segments) ? (c.segments as ClipSegment[]) : null,
        );

        let nextSegs = segs;
        let boundaryChanged = false;
        if (editOp) {
          const remapped = remapClipSegmentsForWordEdit(segs, editOp);
          nextSegs = remapped.segments;
          boundaryChanged = remapped.changed;
        }

        const overlaps =
          changedSpans.length > 0 &&
          nextSegs.some((seg) =>
            changedSpans.some(
              (span) => span.end >= seg.start_sec && span.start <= seg.end_sec,
            ),
          );

        const patch: Record<string, unknown> = {};
        if (boundaryChanged && nextSegs.length > 0) {
          const nextStart = Math.min(...nextSegs.map((s) => s.start_sec));
          const nextEnd = Math.max(...nextSegs.map((s) => s.end_sec));
          patch.start_sec = nextStart;
          patch.end_sec = nextEnd;
          patch.segments = nextSegs;
          if (c.edit_data && typeof c.edit_data === "object") {
            const ed = c.edit_data as Partial<ClipEditData>;
            patch.edit_data = {
              ...ed,
              segments: nextSegs.map((s) => ({
                start_ms: Math.round(s.start_sec * 1000),
                end_ms: Math.round(s.end_sec * 1000),
                ...(typeof s.start_word_idx === "number"
                  ? { start_word_idx: s.start_word_idx }
                  : {}),
                ...(typeof s.end_word_idx === "number"
                  ? { end_word_idx: s.end_word_idx }
                  : {}),
                ...(s.manual_start === true ? { manual_start: true } : {}),
              })),
            };
          }
        }

        const needsReexport = Boolean(c.output_r2_key) && (overlaps || boundaryChanged);
        if (needsReexport) {
          patch.edited_since_export = true;
          editedClipIds.push(doc.id);
        }

        if (Object.keys(patch).length > 0) {
          batch.update(doc.ref, patch);
          batchOps += 1;
          if (boundaryChanged) {
            updatedClips.push({
              id: doc.id,
              start_sec: Number(patch.start_sec),
              end_sec: Number(patch.end_sec),
              segments: nextSegs,
              ...(needsReexport ? { edited_since_export: true } : {}),
            });
          }
        }
      }

      if (batchOps > 0) {
        await withFirestoreRetry(() => batch.commit(), {
          label: `transcript:clipBatch:${id}`,
        });
      }
    }

    await syncWebProjectEditTimeline(id);

    return NextResponse.json({
      words: cleanedWords,
      full_text: fullText,
      updated_at: nextUpdatedAt,
      ...(editedClipIds.length > 0 ? { edited_clip_ids: editedClipIds } : {}),
      ...(updatedClips.length > 0 ? { updated_clips: updatedClips } : {}),
    });
  } catch (err) {
    console.error("[PATCH /api/projects/[id]/transcript]", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : "Failed to save transcript",
      },
      { status: 500 },
    );
  }
}

import { NextResponse } from "next/server";
import { transcriptUpdateSchema } from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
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

    const res = await pool.query<{
      id: string;
      words: unknown;
      full_text: string;
    }>(
      `UPDATE transcripts
       SET words = $1::jsonb,
           full_text = $2
       WHERE project_id = $3
       RETURNING id, words, full_text`,
      [JSON.stringify(cleanedWords), fullText, id],
    );

    const row = res.rows[0];
    if (!row) {
      return NextResponse.json(
        { error: "Transcript not found for project" },
        { status: 404 },
      );
    }

    await syncWebProjectEditTimeline(id);

    return NextResponse.json({
      words: row.words,
      full_text: row.full_text,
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

import { NextResponse } from "next/server";
import { z } from "zod";
import {
  type ClipEditData,
  type ClipPackagingData,
  type ClipSegment,
  getCreditsConfig,
  hasPlanFeature,
  type LayoutMode,
  normalizeClipEditData,
  normalizeClipSegments,
  type WordToken,
} from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import { syncWebProjectEditTimeline } from "@/lib/timeline-sync";
import {
  requireProjectRole,
  resolveProjectAccess,
} from "@/lib/workspace";

const llmPackagingSchema = z.object({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().min(1).max(600),
  hashtags: z.array(z.string().trim().min(1).max(40)).min(2).max(10),
});

function buildMockPackaging(
  clipTitle: string,
  transcriptSnippet: string,
): { title: string; description: string; hashtags: string[] } {
  const words = transcriptSnippet
    .replace(/[^a-zA-Z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 4)
    .slice(0, 4)
    .map((w) => `#${w.toLowerCase()}`);

  const hashtags = Array.from(
    new Set(["#shorts", "#creator", "#clipstack", ...words]),
  ).slice(0, 6);

  return {
    title: clipTitle.slice(0, 100),
    description:
      transcriptSnippet.slice(0, 220).trim() ||
      `Key takeaway from "${clipTitle}".`,
    hashtags,
  };
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const { id } = await context.params;
    const clipRes = await pool.query<{
      id: string;
      project_id: string;
      title: string;
      hook_reason: string;
      start_sec: string;
      end_sec: string;
      segments: ClipSegment[] | null;
      layout_mode: LayoutMode;
      crop_config: { xOffsetRatio?: number; autoTrack?: boolean } | null;
      caption_preset: string;
      edit_data: Partial<ClipEditData> | null;
      words: WordToken[] | null;
    }>(
      `SELECT c.id, c.project_id, c.title, c.hook_reason, c.start_sec, c.end_sec,
              c.segments, c.layout_mode, c.crop_config, c.caption_preset, c.edit_data,
              t.words
       FROM clips c
       LEFT JOIN transcripts t ON t.project_id = c.project_id
       WHERE c.id = $1`,
      [id],
    );

    const clip = clipRes.rows[0];
    if (!clip) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }

    const access = await resolveProjectAccess(auth.user.id, clip.project_id);
    if (!access) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const roleErr = requireProjectRole(access.role, ["owner", "editor"]);
    if (roleErr) return roleErr;

    if (!hasPlanFeature(access.effectivePlanTier, "packaging_tool")) {
      return NextResponse.json(
        {
          error:
            "Packaging tool (titles, descriptions, hashtags) requires Starter or Pro plan.",
        },
        { status: 403 },
      );
    }

    const startSec = Number.parseFloat(clip.start_sec);
    const endSec = Number.parseFloat(clip.end_sec);
    const segments = normalizeClipSegments(startSec, endSec, clip.segments);
    const editData = normalizeClipEditData({
      raw: clip.edit_data,
      startSec,
      endSec,
      segments,
      layoutMode: clip.layout_mode,
      xOffsetRatio: clip.crop_config?.xOffsetRatio,
      autoTrack: clip.crop_config?.autoTrack,
      captionPreset: clip.caption_preset,
    });

    const maxRegens = getCreditsConfig().packagingMaxRegenerationsPerClip;
    const currentCount = editData.packaging?.regenerations_used ?? 0;
    if (currentCount >= maxRegens) {
      return NextResponse.json(
        {
          error: `Packaging regeneration limit reached (${currentCount}/${maxRegens} per clip).`,
        },
        { status: 429 },
      );
    }

    const allWords = Array.isArray(clip.words) ? clip.words : [];
    const snippet = segments
      .flatMap((seg) =>
        allWords.filter((w) => w.e > seg.start_sec && w.s < seg.end_sec),
      )
      .map((w) => w.w)
      .join(" ")
      .trim();

    let generated: { title: string; description: string; hashtags: string[] };
    const apiKey = process.env.GROQ_API_KEY?.trim();

    if (process.env.DEV_MOCK_AI === "true" || !apiKey) {
      generated = buildMockPackaging(clip.title, snippet);
    } else {
      const model = process.env.GROQ_LLM_MODEL || "openai/gpt-oss-120b";
      const groqRes = await fetch(
        "https://api.groq.com/openai/v1/chat/completions",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            temperature: 0.6,
            response_format: { type: "json_object" },
            messages: [
              {
                role: "system",
                content:
                  'Generate short-form social packaging from the clip transcript. Return ONLY valid JSON: { "title": "Punchy hook title under 90 chars", "description": "1-2 concise sentences summarizing the clip", "hashtags": ["#tag1", "#tag2", "#tag3", "#tag4", "#tag5"] }',
              },
              {
                role: "user",
                content: `Clip Working Title: ${clip.title}\nHook Context: ${clip.hook_reason}\nAttempt #${currentCount + 1}\n\nTranscript:\n${snippet || clip.title}`,
              },
            ],
          }),
        },
      );

      if (!groqRes.ok) {
        const errText = await groqRes.text();
        throw new Error(`Packaging LLM error (${groqRes.status}): ${errText.slice(0, 200)}`);
      }

      const json = (await groqRes.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const rawContent = json.choices?.[0]?.message?.content ?? "{}";
      const cleaned = rawContent
        .trim()
        .replace(/^```json\s*/i, "")
        .replace(/^```\s*/i, "")
        .replace(/\s*```$/i, "");
      const parsedPkg = llmPackagingSchema.parse(JSON.parse(cleaned));
      generated = {
        ...parsedPkg,
        hashtags: parsedPkg.hashtags.map((h) =>
          h.startsWith("#") ? h : `#${h.replace(/\s+/g, "")}`,
        ),
      };
    }

    const nextPackaging: ClipPackagingData = {
      title: generated.title,
      description: generated.description,
      hashtags: generated.hashtags,
      regenerations_used: currentCount + 1,
      updated_at: new Date().toISOString(),
    };

    const nextEditData: ClipEditData = {
      ...editData,
      packaging: nextPackaging,
    };

    await pool.query("UPDATE clips SET edit_data = $1::jsonb WHERE id = $2", [
      JSON.stringify(nextEditData),
      id,
    ]);

    await syncWebProjectEditTimeline(clip.project_id);

    return NextResponse.json({
      packaging: nextPackaging,
      maxRegenerations: maxRegens,
      creditsCharged: 0,
    });
  } catch (err) {
    console.error("[POST /api/clips/[id]/packaging]", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : "Failed to generate packaging",
      },
      { status: 500 },
    );
  }
}

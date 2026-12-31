import { NextResponse } from "next/server";
import { z } from "zod";
import {
  type ClipEditData,
  type ClipPackagingData,
  type ClipSegment,
  computePlatformFit,
  getCreditsConfig,
  getSegmentsTotalDuration,
  hasPlanFeature,
  type LayoutMode,
  normalizeClipEditData,
  normalizeClipSegments,
  packagingRequestSchema,
  PLATFORM_CONFIGS,
  type PlatformPackagingVariant,
  type TargetPlatform,
  type WordToken,
} from "@clipstack/shared";
import { getJsonFromS3 } from "@clipstack/shared/storage";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import { syncWebProjectEditTimeline } from "@/lib/timeline-sync";
import {
  buildRemovedTeamResponseIfNeeded,
  requireProjectRole,
  resolveProjectAccess,
} from "@/lib/workspace";

const llmPackagingSchema = z.object({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().min(1).max(600),
  cta: z.string().trim().max(180).optional(),
  hashtags: z.array(z.string().trim().min(1).max(40)).min(2).max(10),
});

function buildPlatformSystemPrompt(platform: TargetPlatform): string {
  switch (platform) {
    case "tiktok":
      return [
        "Generate TikTok-native social packaging from the clip transcript.",
        "Tone: punchy, conversational, scroll-stopping.",
        'Return ONLY valid JSON: { "title": "Punchy on-screen hook line under 60 chars", "description": "1-2 conversational sentences that spark comments", "cta": "Short comment-driving CTA (e.g. Agree or disagree?)", "hashtags": ["#tag1", "#tag2", "#tag3", "#tag4", "#tag5"] }',
        "Do NOT include #shorts. Prefer 4-5 niche + discovery TikTok hashtags.",
      ].join(" ");
    case "instagram_reels":
      return [
        "Generate Instagram Reels-native social packaging from the clip transcript.",
        "Tone: polished, value-packed, saveable and shareable.",
        'Return ONLY valid JSON: { "title": "Clean cover headline under 70 chars", "description": "1-2 crisp, readable sentences summarizing the takeaway", "cta": "Short save/share CTA (e.g. Save this for later or send to a friend)", "hashtags": ["#tag1", "#tag2", "#tag3", "#tag4", "#tag5"] }',
        "Do NOT include #shorts. Prefer 4-6 relevant Instagram Reels hashtags.",
      ].join(" ");
    case "youtube_shorts":
    default:
      return [
        "Generate YouTube Shorts-native social packaging from the clip transcript.",
        "Tone: clear, searchable, curiosity-driven.",
        'Return ONLY valid JSON: { "title": "Searchable hook title under 70 chars", "description": "1-2 concise sentences summarizing the clip takeaway for YouTube viewers", "cta": "Short YouTube CTA (e.g. Subscribe for more breakdowns)", "hashtags": ["#shorts", "#tag2", "#tag3", "#tag4", "#tag5"] }',
        "Always include #shorts plus 3-5 searchable topic hashtags.",
      ].join(" ");
  }
}

function buildMockPackaging(
  platform: TargetPlatform,
  clipTitle: string,
  transcriptSnippet: string,
): { title: string; description: string; cta: string; hashtags: string[] } {
  const words = transcriptSnippet
    .replace(/[^a-zA-Z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 4)
    .slice(0, 4)
    .map((w) => `#${w.toLowerCase()}`);

  const baseDesc =
    transcriptSnippet.slice(0, 200).trim() ||
    `Key takeaway from "${clipTitle}".`;

  if (platform === "tiktok") {
    return {
      title: clipTitle.slice(0, 60),
      description: `${baseDesc} What's your take on this?`,
      cta: "Drop your take in the comments.",
      hashtags: Array.from(
        new Set(["#tiktoktips", "#creator", "#fyp", ...words]),
      ).slice(0, 5),
    };
  }

  if (platform === "instagram_reels") {
    return {
      title: clipTitle.slice(0, 70),
      description: baseDesc,
      cta: "Save this for later and share it with someone who needs it.",
      hashtags: Array.from(
        new Set(["#reels", "#creatorlife", "#tips", ...words]),
      ).slice(0, 6),
    };
  }

  return {
    title: clipTitle.slice(0, 70),
    description: baseDesc,
    cta: "Subscribe for more concise breakdowns.",
    hashtags: Array.from(
      new Set(["#shorts", "#youtubeshorts", "#creator", ...words]),
    ).slice(0, 5),
  };
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    let rawBody: unknown = undefined;
    try {
      const text = await request.text();
      if (text.trim().length > 0) {
        rawBody = JSON.parse(text);
      }
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON request body" },
        { status: 400 },
      );
    }

    const parsedReq = packagingRequestSchema.safeParse(rawBody);
    if (!parsedReq.success) {
      return NextResponse.json(
        { error: "Invalid target platform" },
        { status: 400 },
      );
    }

    const { id } = await context.params;
    const clipSnap = await db.collection(COLLECTIONS.clips).doc(id).get();
    if (!clipSnap.exists) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const cData = clipSnap.data() as Record<string, unknown>;
    const projectId = String(cData.project_id ?? "");

    const access = await resolveProjectAccess(auth.user.id, projectId);
    if (!access) {
      const removedRes = await buildRemovedTeamResponseIfNeeded(
        auth.user.id,
        projectId,
      );
      if (removedRes) return removedRes;
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const roleErr = requireProjectRole(access.role, ["owner", "editor"]);
    if (roleErr) return roleErr;

    const transcriptSnap = await db
      .collection(COLLECTIONS.transcripts)
      .doc(projectId)
      .get();
    const wordsKey = transcriptSnap.exists
      ? (transcriptSnap.data()?.words_r2_key as string | undefined)
      : undefined;
    const transcriptBlob = await getJsonFromS3<{ words?: WordToken[] }>(wordsKey);

    const clip = {
      id: clipSnap.id,
      project_id: projectId,
      title: String(cData.title ?? ""),
      hook_reason: String(cData.hook_reason ?? ""),
      start_sec: String(cData.start_sec ?? "0"),
      end_sec: String(cData.end_sec ?? "0"),
      segments: (Array.isArray(cData.segments) ? cData.segments : null) as ClipSegment[] | null,
      layout_mode: (cData.layout_mode as LayoutMode) || "crop_9_16",
      crop_config: (cData.crop_config as { xOffsetRatio?: number; autoTrack?: boolean } | null) ?? null,
      caption_preset: String(cData.caption_preset ?? "karaoke_lime"),
      edit_data: (cData.edit_data as Partial<ClipEditData> | null) ?? null,
      words: Array.isArray(transcriptBlob?.words) ? transcriptBlob.words : null,
    };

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

    const platformFit =
      editData.platform_fit ??
      computePlatformFit({
        durationSec: getSegmentsTotalDuration(segments),
        segmentCount: segments.length,
        title: clip.title,
        hookReason: clip.hook_reason,
        transcriptText: snippet,
        score: editData.score,
      });

    const targetPlatform: TargetPlatform =
      parsedReq.data?.platform ?? platformFit.best_platform;

    let generated: {
      title: string;
      description: string;
      cta?: string;
      hashtags: string[];
    };
    const apiKey = process.env.GROQ_API_KEY?.trim();

    if (process.env.DEV_MOCK_AI === "true" || !apiKey) {
      generated = buildMockPackaging(targetPlatform, clip.title, snippet);
    } else {
      const model = process.env.GROQ_LLM_MODEL || "openai/gpt-oss-120b";
      const platformCfg = PLATFORM_CONFIGS[targetPlatform];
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
                content: buildPlatformSystemPrompt(targetPlatform),
              },
              {
                role: "user",
                content: `Target Platform: ${platformCfg.label}\nClip Working Title: ${clip.title}\nHook Context: ${clip.hook_reason}\nAttempt #${currentCount + 1}\n\nTranscript:\n${snippet || clip.title}`,
              },
            ],
          }),
        },
      );

      if (!groqRes.ok) {
        const errText = await groqRes.text();
        throw new Error(
          `Packaging LLM error (${groqRes.status}): ${errText.slice(0, 200)}`,
        );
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

    const nowIso = new Date().toISOString();
    const variant: PlatformPackagingVariant = {
      platform: targetPlatform,
      title: generated.title,
      caption: generated.description,
      ...(generated.cta ? { cta: generated.cta } : {}),
      hashtags: generated.hashtags,
      updated_at: nowIso,
    };

    const nextPackaging: ClipPackagingData = {
      title: generated.title,
      description: generated.description,
      hashtags: generated.hashtags,
      platform: targetPlatform,
      by_platform: {
        ...(editData.packaging?.by_platform ?? {}),
        [targetPlatform]: variant,
      },
      regenerations_used: currentCount + 1,
      updated_at: nowIso,
    };

    const nextEditData: ClipEditData = {
      ...editData,
      platform_fit: platformFit,
      packaging: nextPackaging,
    };

    await db.collection(COLLECTIONS.clips).doc(id).update({
      edit_data: nextEditData,
    });

    await syncWebProjectEditTimeline(clip.project_id);

    return NextResponse.json({
      platform: targetPlatform,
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

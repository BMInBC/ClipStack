import Groq from "groq-sdk";
import {
  type ClipPlatformFit,
  type ClipSegment,
  type ClipTitleOptions,
  type ClipViralityScore,
  computePlatformFit,
  getSegmentsTotalDuration,
  normalizeClipEditData,
  type RemixJobPayload,
  resolveWordTimestampOverlaps,
  type WordToken,
} from "@clipstack/shared";
import { COLLECTIONS } from "@clipstack/shared/firestore";
import { getJsonFromS3 } from "@clipstack/shared/storage";
import { db } from "../db.js";
import { requirePositiveDurationSec } from "../credits.js";
import { publishProjectEvent } from "../redis.js";
import {
  buildClipViralityScore,
  type ClipInsertRow,
  createGroqCompletionWithRetry,
  extractJsonObject,
  refineClipsWithProjectAudio,
  replaceDraftClipsTransactionally,
  syncProjectEditTimeline,
} from "./analyze.js";
import { type GroqCallFn, runClippingPipelineV2 } from "./pipeline-v2.js";

function buildMockRemix(words: WordToken[], prompt: string) {
  const firstStart = words[0]?.s ?? 0;
  const lastEnd = words[words.length - 1]?.e ?? 60;
  const span = Math.max(12, lastEnd - firstStart);
  const seg1End = Number((firstStart + Math.min(12, span * 0.22)).toFixed(3));
  const seg2Start = Number((firstStart + span * 0.52).toFixed(3));
  const seg2End = Number(
    Math.min(lastEnd, seg2Start + Math.min(15, span * 0.25)).toFixed(3),
  );

  return [
    {
      title: `Remix Highlight: ${prompt.slice(0, 48)}`,
      hook_reason:
        "Stitches the opening hook together with the core payoff segment.",
      segments: [
        { start_sec: firstStart, end_sec: seg1End },
        { start_sec: seg2Start, end_sec: seg2End },
      ] as ClipSegment[],
    },
  ];
}

export async function processRemixJob(
  payload: RemixJobPayload,
  options?: { callGroq?: GroqCallFn },
): Promise<void> {
  const { projectId, prompt, mode, replaceExisting = false } = payload;

  try {
    const projectSnap = await db.collection(COLLECTIONS.projects).doc(projectId).get();
    if (!projectSnap.exists) {
      throw new Error(`Project not found: ${projectId}`);
    }
    const pData = projectSnap.data() as Record<string, unknown>;
    const project = {
      id: projectSnap.id,
      title: String(pData.title ?? ""),
      duration_sec:
        pData.duration_sec !== null && pData.duration_sec !== undefined
          ? String(pData.duration_sec)
          : null,
    };

    const transcriptSnap = await db
      .collection(COLLECTIONS.transcripts)
      .doc(projectId)
      .get();
    const wordsKey = transcriptSnap.data()?.words_r2_key as string | undefined;
    const blob = await getJsonFromS3<{ words?: WordToken[] }>(wordsKey);
    const rawWords = Array.isArray(blob?.words) ? blob.words : [];
    const words = resolveWordTimestampOverlaps(rawWords).words;
    if (!transcriptSnap.exists || words.length === 0) {
      throw new Error(`Transcript words not available for project ${projectId}`);
    }
    const durationSec = requirePositiveDurationSec(
      project.duration_sec,
      `project ${projectId}`,
    );

    const prepared: Array<{
      title: string;
      hook_reason: string;
      segments: ClipSegment[];
      score?: ClipViralityScore;
      platform_fit?: ClipPlatformFit;
      titleOptions?: ClipTitleOptions | null;
      transcriptText?: string;
    }> = [];

    if (process.env.DEV_MOCK_AI === "true") {
      prepared.push(...buildMockRemix(words, prompt));
    } else {
      const apiKey = process.env.GROQ_API_KEY?.trim();
      if (!apiKey && !options?.callGroq) {
        throw new Error(
          "GROQ_API_KEY is not set. Provide a Groq API key or set DEV_MOCK_AI=true.",
        );
      }

      const groq = apiKey
        ? new Groq({
            apiKey,
            timeout: Number(process.env.GROQ_LLM_TIMEOUT_MS || "240000"),
            maxRetries: 0,
          })
        : ({} as Groq);
      const model = process.env.GROQ_LLM_MODEL || "openai/gpt-oss-120b";

      // Unified v2 pipeline: Extract (sentence IDs) -> Validate -> Dedupe -> Judge -> Remix
      const v2 = await runClippingPipelineV2({
        groq,
        model,
        projectId,
        projectTitle: project.title,
        lens: "custom_prompt",
        customPrompt: prompt,
        words,
        durationSec,
        maxClips: mode === "mix" ? 8 : 6,
        maxRemixes: mode === "single" ? 0 : 5,
        remixRequestPrompt: prompt,
        skipRemixStage: mode === "single",
        allowRemixOverlapWithSingles: mode === "mix",
        callGroq: options?.callGroq ?? createGroqCompletionWithRetry,
        extractJson: extractJsonObject,
      });

      if (mode === "single" || mode === "both") {
        for (const clip of v2.selectedClips) {
          const singleSeg: ClipSegment[] = [
            {
              start_sec: clip.startSec,
              end_sec: clip.endSec,
              start_word_idx: clip.startWordIdx,
              end_word_idx: clip.endWordIdx,
            },
          ];
          const hookReason = (clip.judgeReason || clip.why).slice(0, 500);
          const isUnscored =
            clip.judgeSource === "default_fallback" ||
            clip.editorialScore === null;
          prepared.push({
            title: clip.title,
            hook_reason: hookReason,
            segments: singleSeg,
            score: {
              value: isUnscored ? null : clip.editorialScore,
              hook:
                !isUnscored && clip.hook !== null
                  ? Number((clip.hook * 2).toFixed(1))
                  : null,
              completeness:
                !isUnscored && clip.standalone !== null
                  ? Number((clip.standalone * 2).toFixed(1))
                  : null,
              payoff:
                !isUnscored && clip.payoff !== null
                  ? Number((clip.payoff * 2).toFixed(1))
                  : null,
              relevance:
                !isUnscored && clip.relevance !== null
                  ? Number((clip.relevance * 2).toFixed(1))
                  : null,
              reason: hookReason.slice(0, 220),
              ...(clip.judgeSource ? { judge_source: clip.judgeSource } : {}),
              ...(typeof clip.scoreIsDefault === "boolean"
                ? { score_is_default: clip.scoreIsDefault }
                : {}),
              ...(clip.defaultedFields && clip.defaultedFields.length > 0
                ? { defaulted_fields: clip.defaultedFields }
                : {}),
              ...(clip.rawRatings ? { raw_ratings: clip.rawRatings } : {}),
            },
            ...(isUnscored
              ? {}
              : {
                  platform_fit: computePlatformFit({
                    durationSec: getSegmentsTotalDuration(singleSeg),
                    segmentCount: 1,
                    title: clip.title,
                    hookReason,
                    transcriptText: clip.text,
                    raw: { best_platform: clip.bestPlatform, reason: hookReason.slice(0, 220) },
                  }),
                }),
            ...(clip.titleOptions ? { titleOptions: clip.titleOptions } : {}),
            transcriptText: clip.text,
          });
        }
      }

      if (mode === "mix" || mode === "both") {
        for (const remix of v2.remixes) {
          if (remix.segments.length < 2) continue;
          const hookReason = (remix.judgeReason || remix.why).slice(0, 500);
          prepared.push({
            title: remix.title,
            hook_reason: hookReason,
            segments: remix.segments,
            ...(remix.editorialScore !== undefined && remix.editorialScore !== null
              ? {
                  score: {
                    value: remix.editorialScore,
                    hook:
                      remix.hook !== undefined && remix.hook !== null
                        ? Number((remix.hook * 2).toFixed(1))
                        : null,
                    completeness:
                      remix.standalone !== undefined && remix.standalone !== null
                        ? Number((remix.standalone * 2).toFixed(1))
                        : null,
                    payoff:
                      remix.payoff !== undefined && remix.payoff !== null
                        ? Number((remix.payoff * 2).toFixed(1))
                        : null,
                    relevance:
                      remix.relevance !== undefined && remix.relevance !== null
                        ? Number((remix.relevance * 2).toFixed(1))
                        : null,
                    reason: hookReason.slice(0, 220),
                    ...(remix.judgeSource ? { judge_source: remix.judgeSource } : {}),
                  },
                }
              : {}),
            ...(remix.titleOptions ? { titleOptions: remix.titleOptions } : {}),
          });
        }
      }

      if (prepared.length === 0) {
        if (mode === "mix") {
          throw new Error("couldn't build a remix from this video");
        }
        if (v2.partial) {
          throw new Error(
            "Some parts of the video couldn't be analyzed. Please try again.",
          );
        }
        throw new Error(
          "No matching clips found for that request. Try describing the topic differently.",
        );
      }
    }

    const clipsToInsert: ClipInsertRow[] = [];
    for (const clip of prepared) {
      if (clip.segments.length === 0) continue;
      // Bounding span keeps start_sec < end_sec even for out-of-order remixes;
      // `segments` strictly retains play order (hook first, support(s), payoff last).
      const rangeStartSec = Math.min(...clip.segments.map((s) => s.start_sec));
      const rangeEndSec = Math.max(...clip.segments.map((s) => s.end_sec));

      const clipScore = buildClipViralityScore(
        clip.score,
        clip.hook_reason,
        clip.segments,
      );
      const snippet =
        clip.transcriptText ??
        clip.segments
          .flatMap((seg) =>
            words.filter((w) => w.e > seg.start_sec && w.s < seg.end_sec),
          )
          .map((w) => w.w)
          .join(" ");
      const isUnscoredClip =
        clipScore.value === null || clipScore.judge_source === "default_fallback";
      const platformFit = isUnscoredClip
        ? undefined
        : (clip.platform_fit ??
            computePlatformFit({
              durationSec: getSegmentsTotalDuration(clip.segments),
              segmentCount: clip.segments.length,
              title: clip.title,
              hookReason: clip.hook_reason,
              transcriptText: snippet,
              score: clipScore,
            }));
      const editData = normalizeClipEditData({
        raw: {
          score: clipScore,
          ...(platformFit ? { platform_fit: platformFit } : {}),
          ...(clip.titleOptions
            ? { title_options: clip.titleOptions, title_edited: false }
            : {}),
        },
        startSec: rangeStartSec,
        endSec: rangeEndSec,
        segments: clip.segments,
        layoutMode: "crop_9_16",
        xOffsetRatio: 0.5,
        autoTrack: true,
        captionPreset: "karaoke_lime",
      });

      clipsToInsert.push({
        title: clip.title,
        hook_reason: clip.hook_reason,
        start_sec: rangeStartSec,
        end_sec: rangeEndSec,
        segments: clip.segments,
        edit_data: editData,
      });
    }

    // Snap newly created remix cuts against project audio so preview and export match
    const audioSnappedClips = await refineClipsWithProjectAudio(
      projectId,
      clipsToInsert,
      words,
      durationSec,
    );

    // Delete old draft clips only when we have at least one valid replacement,
    // inside a single transaction. Never delete written_assets.
    const addedCount = await replaceDraftClipsTransactionally(
      projectId,
      audioSnappedClips,
      { deleteExistingDrafts: replaceExisting },
    );

    await syncProjectEditTimeline(projectId);

    await publishProjectEvent({
      type: "project.remixed",
      projectId,
      addedCount,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const friendly = /413|request too large|\btpm\b/i.test(raw)
      ? "That section was too large for the AI model. Please try a shorter remix prompt."
      : /429|rate[_ ]?limit/i.test(raw)
        ? "Our AI service is momentarily busy. Please wait a few seconds and try again."
        : raw.slice(0, 500);
    await publishProjectEvent({
      type: "project.remix_failed",
      projectId,
      errorMessage: friendly,
      timestamp: new Date().toISOString(),
    }).catch(() => undefined);
    throw err;
  }
}

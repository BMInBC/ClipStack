import Groq from "groq-sdk";
import { z } from "zod";
import {
  type ClipPlatformFit,
  type ClipSegment,
  type ClipViralityScore,
  computePlatformFit,
  getSegmentsTotalDuration,
  type LlmRemixResult,
  llmRemixResultSchema,
  normalizeClipEditData,
  type RemixJobPayload,
  type RemixMode,
  type WordToken,
} from "@clipstack/shared";
import { pool } from "../db.js";
import { publishProjectEvent } from "../redis.js";
import {
  buildClipViralityScore,
  buildSnappedMomentExcerpt,
  createGroqCompletionWithRetry,
  extractJsonObject,
  snapSegmentsToWordBoundaries,
  splitTranscriptIntoChunks,
  syncProjectEditTimeline,
} from "./analyze.js";

function buildMockRemix(words: WordToken[], prompt: string): LlmRemixResult {
  const firstStart = words[0]?.s ?? 0;
  const lastEnd = words[words.length - 1]?.e ?? 60;
  const span = Math.max(12, lastEnd - firstStart);
  const seg1End = Number((firstStart + Math.min(12, span * 0.22)).toFixed(3));
  const seg2Start = Number((firstStart + span * 0.52).toFixed(3));
  const seg2End = Number(
    Math.min(lastEnd, seg2Start + Math.min(15, span * 0.25)).toFixed(3),
  );

  return {
    clips: [
      {
        title: `Remix Highlight: ${prompt.slice(0, 48)}`,
        hook_reason:
          "Stitches the opening hook together with the core payoff segment.",
        segments: [
          { start_sec: firstStart, end_sec: seg1End },
          { start_sec: seg2Start, end_sec: seg2End },
        ],
      },
    ],
  };
}

function buildModeInstructions(mode: RemixMode): string {
  switch (mode) {
    case "single":
      return `Generate 3 to 6 contiguous single-range clips matching the creator's prompt.
Each clip should have a single item in "segments": [{ "start_sec": ..., "end_sec": ... }] lasting 20 to 75 seconds.`;
    case "both":
      return `Generate 3 to 5 clips matching the creator's prompt: include both stitched multi-segment compilation clips (2 to 4 non-contiguous moments combined) AND standout single-moment clips.`;
    case "mix":
    default:
      return `Generate 3 to 5 stitched multi-segment highlight/compilation clips matching the creator's prompt.
EVERY clip MUST have 2 to 4 separate non-contiguous entries in "segments" ("segments": [{ "start_sec": ..., "end_sec": ... }, ...]) pulled from across the transcript into one cohesive 35 to 95 second story or summary. Never return a 1-segment clip in mix mode.`;
  }
}

export async function processRemixJob(payload: RemixJobPayload): Promise<void> {
  const { projectId, prompt, mode, replaceExisting = false } = payload;

  try {
    const projectRes = await pool.query<{
      id: string;
      title: string;
    }>(
      `SELECT id, title
       FROM projects
       WHERE id = $1`,
      [projectId],
    );

    const project = projectRes.rows[0];
    if (!project) {
      throw new Error(`Project not found: ${projectId}`);
    }

    const transcriptRes = await pool.query<{ words: WordToken[] }>(
      "SELECT words FROM transcripts WHERE project_id = $1",
      [projectId],
    );
    const transcript = transcriptRes.rows[0];
    if (!transcript || !Array.isArray(transcript.words) || transcript.words.length === 0) {
      throw new Error(`Transcript words not available for project ${projectId}`);
    }

    const words = transcript.words;

    let result: LlmRemixResult;

    if (process.env.DEV_MOCK_AI === "true") {
      result = buildMockRemix(words, prompt);
    } else {
      const apiKey = process.env.GROQ_API_KEY?.trim();
      if (!apiKey) {
        throw new Error(
          "GROQ_API_KEY is not set. Provide a Groq API key or set DEV_MOCK_AI=true.",
        );
      }

      const groq = new Groq({
        apiKey,
        timeout: Number(process.env.GROQ_LLM_TIMEOUT_MS || "240000"),
        maxRetries: 0,
      });
      const model = process.env.GROQ_LLM_MODEL || "openai/gpt-oss-120b";
      const maxChunkChars = Math.max(
        4000,
        Number.parseInt(process.env.GROQ_MAX_CHUNK_CHARS || "7500", 10) || 7500,
      );
      const chunks = splitTranscriptIntoChunks(words, maxChunkChars);

      const sharedClipRules = `Rules:
- ${buildModeInstructions(mode)}
- For individual-topic mixes and standalone clips, cut off spoken point/step/list numbers (e.g., "Here's the first one", "The second point is", "Now here's number three", "Number five is", "Step 4", "That's number one"). Start start_sec immediately after the numbering phrase on the substantive point itself (e.g., "Get serious", "Get smart", "You've got to get going", "Get away").
- COMPLETE CONTEXT & SOLID POINT PER CUT: Every individual segment MUST be a self-contained thought (10 to 40 seconds) with enough context to stand on its own AND finish a solid point BEFORE moving to the next cut. Never jump to the next cut while an explanation is unfinished, and ensure the FINAL segment ends on a decisive, satisfying conclusion.
- UNPUNCTUATED TRANSCRIPT WARNING: The transcript may have missing periods and arbitrary line breaks. Read the actual spoken words across line breaks — NEVER start or end a clip or cut mid-sentence or mid-clause (never end on "not", "as a result", "you've", or "had").
- No micro-cuts or overlapping cuts: every segment in segments MUST be at least 8 seconds, MUST NOT overlap any other segment in the same clip, and MUST end on a completed sentence/thought.
- Every start_sec and end_sec MUST come strictly from the provided transcript timestamps, and every segment MUST include exact verbatim "start_phrase" (first 4-6 words) and "end_phrase" (last 4-6 words) copied from the transcript so cuts snap to the exact spoken word. Never invent timestamps beyond the transcript.
- Keep segments in logical/chronological narrative progression without abrupt backwards jumps or duplicating the exact same lines.`;

      if (chunks.length <= 1) {
        const timestampedTranscript = chunks[0] ?? "";
        const systemPrompt = `You are an expert short-form video editor specializing in remixing and stitching highlights from long-form transcripts.
Return ONLY valid JSON matching this exact shape:
{
  "clips": [
    {
      "title": "Concise punchy title",
      "hook_reason": "1-2 sentences explaining why these combined moments work together",
      "segments": [
        { "start_sec": 12.4, "end_sec": 24.8 },
        { "start_sec": 134.2, "end_sec": 152.0 }
      ]
    }
  ]
}

${sharedClipRules}`;

        const userPrompt = `Project Title: ${project.title}
Creator Remix Prompt: ${prompt}

Timestamped Transcript:
${timestampedTranscript}`;

        const content = await createGroqCompletionWithRetry(groq, {
          model,
          temperature: 0.4,
          systemPrompt,
          userPrompt,
        });

        const parsedJson = extractJsonObject(content);
        result = llmRemixResultSchema.parse(parsedJson);
      } else {
        const momentMapSchema = z.object({
          moments: z
            .array(
              z.object({
                label: z.string().trim().min(1).max(120),
                quote_summary: z.string().trim().min(1).max(320),
                start_sec: z.number().nonnegative(),
                end_sec: z.number().positive(),
                start_phrase: z.string().trim().max(200).optional(),
                end_phrase: z.string().trim().max(200).optional(),
              }),
            )
            .default([]),
        });

        const mapSystemPrompt = `You are an expert short-form video editor scanning one section of a long-form transcript for moments matching the creator's remix prompt.
Return ONLY valid JSON matching this exact shape:
{
  "moments": [
    {
      "label": "Short topic label",
      "quote_summary": "Concise summary of what is said in this moment",
      "start_sec": 12.4,
      "end_sec": 28.6,
      "start_phrase": "exact first 4 to 6 words",
      "end_phrase": "exact last 4 to 6 words"
    }
  ]
}

Rules:
- Find 3 to 5 complete-idea, non-overlapping moments in THIS section relevant to the creator's remix prompt (or fewer if this section has less relevant material).
- Exclude spoken point/step/list numbers from start_sec so each moment opens cleanly on the substantive idea.
- Each moment MUST be a self-contained thought of 10 to 40 seconds with both its setup context AND a solid finished point/payoff — read across missing periods and line breaks so you NEVER cut off mid-sentence, mid-clause, or mid-analogy.
- Every start_sec and end_sec MUST come strictly from the provided transcript timestamps, and every moment MUST include verbatim "start_phrase" and "end_phrase".`;

        const allMoments: Array<{
          label: string;
          quote_summary: string;
          start_sec: number;
          end_sec: number;
          start_phrase?: string;
          end_phrase?: string;
          excerpt?: string;
        }> = [];

        const splitTextInHalf = (text: string): [string, string] | null => {
          const lines = text.split("\n").filter((l) => l.trim().length > 0);
          if (lines.length < 2) return null;
          const mid = Math.ceil(lines.length / 2);
          return [lines.slice(0, mid).join("\n"), lines.slice(mid).join("\n")];
        };

        const runRemixChunk = async (
          sectionText: string,
          sectionLabel: string,
          allowSplit: boolean,
        ): Promise<typeof allMoments> => {
          const chunkUserPrompt = `Project Title: ${project.title}
Section ${sectionLabel}
Creator Remix Prompt: ${prompt}

Timestamped Transcript Section:
${sectionText}`;

          try {
            const chunkContent = await createGroqCompletionWithRetry(groq, {
              model,
              temperature: 0.35,
              systemPrompt: mapSystemPrompt,
              userPrompt: chunkUserPrompt,
            });
            const raw = extractJsonObject(chunkContent) as { moments?: unknown };
            const rawList = Array.isArray(raw?.moments) ? raw.moments : [];
            const collected: typeof allMoments = [];
            for (const entry of rawList) {
              const parsed = momentMapSchema.shape.moments
                .removeDefault()
                .element.safeParse(entry);
              if (!parsed.success) continue;
              const m = parsed.data;
              if (m.end_sec - m.start_sec < 6.0) continue;
              const snappedMoment = buildSnappedMomentExcerpt(
                words,
                m.start_sec,
                m.end_sec,
                {
                  stripListNumbers: true,
                  startPhrase: m.start_phrase,
                  endPhrase: m.end_phrase,
                },
              );
              if (snappedMoment.endSec - snappedMoment.startSec >= 6.0) {
                collected.push({
                  ...m,
                  start_sec: snappedMoment.startSec,
                  end_sec: snappedMoment.endSec,
                  excerpt: snappedMoment.excerpt,
                });
              }
            }
            return collected;
          } catch (chunkErr) {
            if (allowSplit) {
              const halves = splitTextInHalf(sectionText);
              if (halves) {
                console.warn(
                  `[worker:remix] Section ${sectionLabel} failed (${chunkErr instanceof Error ? chunkErr.message : String(chunkErr)}); retrying as two halves...`,
                );
                const first = await runRemixChunk(
                  halves[0],
                  `${sectionLabel} (part a)`,
                  false,
                );
                const second = await runRemixChunk(
                  halves[1],
                  `${sectionLabel} (part b)`,
                  false,
                );
                return [...first, ...second];
              }
            }
            console.warn(
              `[worker:remix] Section ${sectionLabel} skipped:`,
              chunkErr instanceof Error ? chunkErr.message : String(chunkErr),
            );
            return [];
          }
        };

        for (let idx = 0; idx < chunks.length; idx++) {
          const found = await runRemixChunk(
            chunks[idx]!,
            `${idx + 1} of ${chunks.length}`,
            true,
          );
          allMoments.push(...found);
        }

        if (allMoments.length === 0) {
          throw new Error(
            "No matching moments found across transcript for this remix prompt",
          );
        }

        const reduceSystemPrompt = `You are an expert short-form video editor assembling final remixed clips from timestamped highlights pulled across a long-form video.
Return ONLY valid JSON matching this exact shape:
{
  "clips": [
    {
      "title": "Concise punchy title",
      "hook_reason": "1-2 sentences explaining why these combined moments work together",
      "segments": [
        { "start_sec": 12.4, "end_sec": 24.8 },
        { "start_sec": 134.2, "end_sec": 152.0 }
      ]
    }
  ]
}

${sharedClipRules}
- Read the verbatim "Excerpt" of each candidate below carefully before choosing. Only stitch moments whose context is clear on its own, whose idea finishes completely before the next cut, and whose FINAL segment delivers a solid concluding point.
- You MUST use exact start_sec and end_sec ranges from the Extracted Moments list below (do not invent or modify timestamps).`;

        const momentsListText = allMoments
          .slice(0, 18)
          .map(
            (m, i) =>
              `[${i + 1}] (${m.start_sec.toFixed(2)} - ${m.end_sec.toFixed(2)}) ${m.label.slice(0, 80)}: ${m.quote_summary.slice(0, 140)}${m.excerpt ? `\n    Excerpt: "${m.excerpt.slice(0, 180)}"` : ""}`,
          )
          .join("\n");

        const reduceUserPrompt = `Project Title: ${project.title}
Creator Remix Prompt: ${prompt}

Extracted Moments Across Full Video:
${momentsListText}`;

        const reduceContent = await createGroqCompletionWithRetry(groq, {
          model,
          temperature: 0.4,
          systemPrompt: reduceSystemPrompt,
          userPrompt: reduceUserPrompt,
        });
        const parsedReduce = llmRemixResultSchema.parse(
          extractJsonObject(reduceContent),
        );
        result = {
          clips: parsedReduce.clips.map((rc) => ({
            ...rc,
            segments: rc.segments?.map((seg) => {
              const match = allMoments.find(
                (m) =>
                  Math.abs(m.start_sec - seg.start_sec) <= 1.5 &&
                  Math.abs(m.end_sec - seg.end_sec) <= 1.5,
              );
              return match
                ? {
                    ...seg,
                    start_phrase: seg.start_phrase ?? match.start_phrase,
                    end_phrase: seg.end_phrase ?? match.end_phrase,
                  }
                : seg;
            }),
          })),
        };
      }
    }

    if (replaceExisting) {
      await pool.query(
        "DELETE FROM clips WHERE project_id = $1 AND status = 'draft'",
        [projectId],
      );
    }

    const keepSpokenNumbers =
      /\b(keep|include|with)\s+(the\s+)?(point|step|list)?\s*numbers?\b/i.test(
        prompt,
      );

    const prepared: Array<{
      title: string;
      hook_reason: string;
      segments: ClipSegment[];
      score?: ClipViralityScore;
      platform_fit?: ClipPlatformFit;
    }> = [];

    for (const clip of result.clips) {
      let snappedSegments: ClipSegment[] = snapSegmentsToWordBoundaries(
        words,
        clip.segments,
        clip.start_sec,
        clip.end_sec,
        { stripListNumbers: !keepSpokenNumbers },
      ).slice(0, 12);
      if (snappedSegments.length === 0) continue;

      if (mode === "single") {
        const firstSeg = snappedSegments[0]!;
        const lastSeg = snappedSegments[snappedSegments.length - 1]!;
        snappedSegments = [
          { start_sec: firstSeg.start_sec, end_sec: lastSeg.end_sec },
        ];
      }

      prepared.push({
        title: clip.title,
        hook_reason: clip.hook_reason,
        segments: snappedSegments,
        score: clip.score,
        platform_fit: clip.platform_fit,
      });
    }

    const clipsToInsert =
      mode === "mix"
        ? (() => {
            const multiCut = prepared.filter((c) => c.segments.length >= 2);
            return multiCut.length > 0 ? multiCut : prepared;
          })()
        : prepared;

    let addedCount = 0;
    for (const clip of clipsToInsert) {
      const firstSeg = clip.segments[0]!;
      const lastSeg = clip.segments[clip.segments.length - 1]!;
      const clipScore = buildClipViralityScore(
        clip.score,
        clip.hook_reason,
        clip.segments,
      );
      const remixSnippet = clip.segments
        .flatMap((seg) =>
          words.filter((w) => w.e > seg.start_sec && w.s < seg.end_sec),
        )
        .map((w) => w.w)
        .join(" ");
      const platformFit = computePlatformFit({
        durationSec: getSegmentsTotalDuration(clip.segments),
        segmentCount: clip.segments.length,
        title: clip.title,
        hookReason: clip.hook_reason,
        transcriptText: remixSnippet,
        score: clipScore,
        raw: clip.platform_fit,
      });
      const editData = normalizeClipEditData({
        raw: { score: clipScore, platform_fit: platformFit },
        startSec: firstSeg.start_sec,
        endSec: lastSeg.end_sec,
        segments: clip.segments,
        layoutMode: "crop_9_16",
        xOffsetRatio: 0.5,
        autoTrack: true,
        captionPreset: "karaoke_lime",
      });

      await pool.query(
        `INSERT INTO clips (project_id, title, hook_reason, start_sec, end_sec, segments, layout_mode, crop_config, caption_preset, edit_data, status)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'crop_9_16', '{"xOffsetRatio": 0.5, "autoTrack": true}'::jsonb, 'karaoke_lime', $7::jsonb, 'draft')`,
        [
          projectId,
          clip.title,
          clip.hook_reason,
          firstSeg.start_sec,
          lastSeg.end_sec,
          JSON.stringify(clip.segments),
          JSON.stringify(editData),
        ],
      );
      addedCount += 1;
    }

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
    });
    throw err;
  }
}

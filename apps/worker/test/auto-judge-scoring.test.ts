import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type Groq from "groq-sdk";
import {
  computePlatformFit,
  normalizeClipEditData,
  selectAutoClipsWithVariety,
  type JudgedCandidate,
  type WordToken,
} from "@clipstack/shared";
import {
  runClippingPipelineV2,
  type GroqCallFn,
} from "../src/processors/pipeline-v2.js";

function buildWordsForSentences(count: number, secPerSentence = 8): WordToken[] {
  const words: WordToken[] = [];
  let cursor = 0;
  for (let i = 0; i < count; i++) {
    const sentenceWords = [
      `Topic${i + 1}`,
      "explains",
      "a",
      "practical",
      "insight",
      "for",
      "creators",
      "today.",
    ];
    const wordDur = (secPerSentence - 0.5) / sentenceWords.length;
    for (const w of sentenceWords) {
      const s = Number(cursor.toFixed(3));
      const e = Number((cursor + wordDur * 0.85).toFixed(3));
      words.push({ w, s, e, startMs: Math.round(s * 1000), endMs: Math.round(e * 1000), granularity: "word" });
      cursor += wordDur;
    }
    cursor += 0.5;
  }
  return words;
}

const dummyGroq = {} as Groq;
const extractJson = (raw: string) => JSON.parse(raw);

describe("Priority 1 — Auto-Lens Judge Scoring & Diagnostics", () => {
  it("1. handles valid Judge responses with full diagnostics and no 0-score prompt anchor", async () => {
    const words = buildWordsForSentences(24, 8);
    let capturedJudgeSystem = "";

    const callGroq: GroqCallFn = async (_groq, params) => {
      if (params.systemPrompt.includes("compact whole-video profile")) {
        return JSON.stringify({
          video_type: "podcast interview",
          speakers: ["Host", "Guest"],
          main_topics: ["growth", "habits"],
          summary: "Interview on creator growth.",
        });
      }
      if (params.systemPrompt.includes("Find the strongest standalone moments")) {
        return JSON.stringify({
          candidates: [
            {
              start_id: "S0001",
              end_id: "S0005",
              category: "hook",
              title: "Why consistency beats talent",
              why: "Strong hook.",
              opening_quote: "Topic1 explains",
            },
            {
              start_id: "S0010",
              end_id: "S0014",
              category: "advice",
              title: "Daily publishing loop",
              why: "Actionable framework.",
              opening_quote: "Topic10 explains",
            },
          ],
        });
      }
      capturedJudgeSystem = params.systemPrompt;
      return JSON.stringify({
        results: [
          {
            candidate_id: "C1",
            verdict: "keep",
            category: "hook",
            hook: 5,
            standalone: 4,
            payoff: 5,
            relevance: 4,
            best_platform: "tiktok",
            reason: "Punchy opener and strong close.",
          },
          {
            candidate_id: "C2",
            verdict: "keep",
            category: "advice",
            hook: 4,
            standalone: 5,
            payoff: 4,
            relevance: 5,
            best_platform: "youtube_shorts",
            reason: "Clear framework.",
          },
        ],
      });
    };

    const res = await runClippingPipelineV2({
      groq: dummyGroq,
      model: "mock-model",
      projectId: "p1-valid",
      projectTitle: "Growth Podcast",
      lens: "auto",
      customPrompt: null,
      words,
      durationSec: 200,
      skipRemixStage: true,
      callGroq,
      extractJson,
    });

    // Judge prompt must never anchor ratings to 0
    assert.equal(capturedJudgeSystem.includes('"hook":0'), false);
    assert.equal(res.selectedClips.length, 2);
    for (const clip of res.selectedClips) {
      assert.equal(clip.judgeSource, "judge");
      assert.equal(clip.scoreIsDefault, false);
      assert.deepEqual(clip.defaultedFields, []);
      assert.equal(clip.editorialScore, 90);
      assert.ok(clip.rawRatings);
    }
  });

  it("2. handles malformed Judge responses without silently assigning 60 or dropping valid candidates", async () => {
    const words = buildWordsForSentences(20, 8);
    let judgeCalls = 0;

    const callGroq: GroqCallFn = async (_groq, params) => {
      if (params.systemPrompt.includes("compact whole-video profile")) {
        return JSON.stringify({ video_type: "talk", speakers: [], main_topics: [], summary: "" });
      }
      if (params.systemPrompt.includes("Find the strongest standalone moments")) {
        return JSON.stringify({
          candidates: [
            { start_id: "S0001", end_id: "S0005", category: "story", title: "Story A", why: "Good story", opening_quote: "" },
            { start_id: "S0010", end_id: "S0014", category: "advice", title: "Tip B", why: "Good tip", opening_quote: "" },
          ],
        });
      }
      if (params.systemPrompt.includes("checking whether each standalone clip stops TOO EARLY")) {
        return JSON.stringify({ adjustments: [] });
      }
      if (params.systemPrompt.includes("short-form video clip titles")) {
        return JSON.stringify({ titles: [] });
      }
      judgeCalls += 1;
      // Malformed JSON (missing results array)
      return JSON.stringify({ unexpected: "shape" });
    };

    const res = await runClippingPipelineV2({
      groq: dummyGroq,
      model: "mock-model",
      projectId: "p1-malformed",
      projectTitle: "Talk",
      lens: "auto",
      customPrompt: null,
      words,
      durationSec: 170,
      skipRemixStage: true,
      callGroq,
      extractJson,
    });

    // Retried by splitting 2 candidates into 1 + 1 (1 initial + 2 retries = 3 calls)
    assert.equal(judgeCalls, 3);
    // Candidates are NOT silently eliminated, and are explicitly unscored (null, NEVER 60)
    assert.equal(res.selectedClips.length, 2);
    for (const clip of res.selectedClips) {
      assert.equal(clip.judgeSource, "default_fallback");
      assert.equal(clip.scoreIsDefault, true);
      assert.equal(clip.editorialScore, null);
      assert.equal(clip.hook, null);
      assert.equal(clip.standalone, null);
      assert.equal(clip.payoff, null);
      assert.equal(clip.relevance, null);
      assert.deepEqual(clip.defaultedFields, [
        "hook",
        "standalone",
        "payoff",
        "relevance",
      ]);
    }
  });

  it("3. handles missing scoring dimensions (partial defaults) without faking 3s", async () => {
    const words = buildWordsForSentences(16, 8);

    const callGroq: GroqCallFn = async (_groq, params) => {
      if (params.systemPrompt.includes("compact whole-video profile")) {
        return JSON.stringify({ video_type: "talk", speakers: [], main_topics: [], summary: "" });
      }
      if (params.systemPrompt.includes("Find the strongest standalone moments")) {
        return JSON.stringify({
          candidates: [
            { start_id: "S0001", end_id: "S0005", category: "advice", title: "Partial clip", why: "Helpful", opening_quote: "" },
          ],
        });
      }
      return JSON.stringify({
        results: [
          {
            candidate_id: "C1",
            verdict: "keep",
            category: "advice",
            hook: 5,
            standalone: 4,
            payoff: null,
            // relevance omitted
            best_platform: "youtube_shorts",
            reason: "Strong opening and clarity.",
          },
        ],
      });
    };

    const res = await runClippingPipelineV2({
      groq: dummyGroq,
      model: "mock-model",
      projectId: "p1-partial",
      projectTitle: "Talk",
      lens: "auto",
      customPrompt: null,
      words,
      durationSec: 140,
      skipRemixStage: true,
      callGroq,
      extractJson,
    });

    assert.equal(res.selectedClips.length, 1);
    const clip = res.selectedClips[0]!;
    assert.equal(clip.judgeSource, "judge_partial_default");
    assert.equal(clip.scoreIsDefault, true);
    assert.deepEqual(clip.defaultedFields, ["payoff", "relevance"]);
    assert.equal(clip.hook, 5);
    assert.equal(clip.standalone, 4);
    assert.equal(clip.payoff, null);
    assert.equal(clip.relevance, null);
    // Computed strictly from scored dimensions: (5 + 4) / (2 * 5) * 100 = 90
    assert.equal(clip.editorialScore, 90);
    assert.deepEqual(clip.rawRatings, {
      hook: 5,
      standalone: 4,
      payoff: null,
      relevance: null,
    });
  });

  it("4. recovers missing candidates from truncated Judge responses via split-retry", async () => {
    const words = buildWordsForSentences(30, 8);
    let judgeCallIdx = 0;

    const callGroq: GroqCallFn = async (_groq, params) => {
      if (params.systemPrompt.includes("compact whole-video profile")) {
        return JSON.stringify({ video_type: "talk", speakers: [], main_topics: [], summary: "" });
      }
      if (params.systemPrompt.includes("Find the strongest standalone moments")) {
        return JSON.stringify({
          candidates: [
            { start_id: "S0001", end_id: "S0005", category: "hook", title: "Clip 1", why: "w1", opening_quote: "" },
            { start_id: "S0007", end_id: "S0011", category: "advice", title: "Clip 2", why: "w2", opening_quote: "" },
            { start_id: "S0013", end_id: "S0017", category: "story", title: "Clip 3", why: "w3", opening_quote: "" },
            { start_id: "S0019", end_id: "S0023", category: "answer", title: "Clip 4", why: "w4", opening_quote: "" },
          ],
        });
      }
      if (params.systemPrompt.includes("checking whether each standalone clip stops TOO EARLY")) {
        return JSON.stringify({ adjustments: [] });
      }
      if (params.systemPrompt.includes("short-form video clip titles")) {
        return JSON.stringify({ titles: [] });
      }
      judgeCallIdx += 1;
      if (judgeCallIdx === 1) {
        // Truncated response: only C1 and C2 returned, C3 and C4 omitted
        return JSON.stringify({
          results: [
            { candidate_id: "C1", verdict: "keep", category: "hook", hook: 4, standalone: 4, payoff: 4, relevance: 4, best_platform: "tiktok", reason: "Good 1" },
            { candidate_id: "C2", verdict: "keep", category: "advice", hook: 5, standalone: 5, payoff: 4, relevance: 4, best_platform: "youtube_shorts", reason: "Good 2" },
          ],
        });
      }
      if (params.userPrompt.includes("--- C3")) {
        return JSON.stringify({
          results: [
            { candidate_id: "C3", verdict: "keep", category: "story", hook: 5, standalone: 4, payoff: 5, relevance: 5, best_platform: "instagram_reels", reason: "Recovered 3" },
          ],
        });
      }
      // C4 still missing on retry -> explicitly unscored fallback
      return JSON.stringify({ results: [] });
    };

    const res = await runClippingPipelineV2({
      groq: dummyGroq,
      model: "mock-model",
      projectId: "p1-truncated",
      projectTitle: "Talk",
      lens: "auto",
      customPrompt: null,
      words,
      durationSec: 250,
      skipRemixStage: true,
      callGroq,
      extractJson,
    });

    assert.equal(judgeCallIdx, 3);
    assert.equal(res.selectedClips.length, 4);
    const byTitle = new Map(res.selectedClips.map((c) => [c.title, c]));
    assert.equal(byTitle.get("Clip 3")?.judgeSource, "judge");
    assert.equal(byTitle.get("Clip 3")?.editorialScore, 95);
    assert.equal(byTitle.get("Clip 4")?.judgeSource, "default_fallback");
    assert.equal(byTitle.get("Clip 4")?.editorialScore, null);
  });

  it("5. splits and retries failed Judge batches without losing candidates when retries still fail", async () => {
    const words = buildWordsForSentences(24, 8);
    let judgeCallIdx = 0;

    const callGroq: GroqCallFn = async (_groq, params) => {
      if (params.systemPrompt.includes("compact whole-video profile")) {
        return JSON.stringify({ video_type: "talk", speakers: [], main_topics: [], summary: "" });
      }
      if (params.systemPrompt.includes("Find the strongest standalone moments")) {
        return JSON.stringify({
          candidates: [
            { start_id: "S0001", end_id: "S0005", category: "hook", title: "Batch A", why: "wa", opening_quote: "" },
            { start_id: "S0010", end_id: "S0014", category: "story", title: "Batch B", why: "wb", opening_quote: "" },
          ],
        });
      }
      if (params.systemPrompt.includes("checking whether each standalone clip stops TOO EARLY")) {
        return JSON.stringify({ adjustments: [] });
      }
      if (params.systemPrompt.includes("short-form video clip titles")) {
        return JSON.stringify({ titles: [] });
      }
      judgeCallIdx += 1;
      if (judgeCallIdx === 1) {
        throw new Error("429 Too Many Requests");
      }
      if (params.userPrompt.includes("--- C1")) {
        return JSON.stringify({
          results: [
            { candidate_id: "C1", verdict: "keep", category: "hook", hook: 4, standalone: 5, payoff: 4, relevance: 4, best_platform: "tiktok", reason: "Recovered A" },
          ],
        });
      }
      throw new Error("503 Service Unavailable");
    };

    const res = await runClippingPipelineV2({
      groq: dummyGroq,
      model: "mock-model",
      projectId: "p1-failed-batch",
      projectTitle: "Talk",
      lens: "auto",
      customPrompt: null,
      words,
      durationSec: 200,
      skipRemixStage: true,
      callGroq,
      extractJson,
    });

    assert.equal(judgeCallIdx, 3);
    assert.equal(res.selectedClips.length, 2);
    const a = res.selectedClips.find((c) => c.title === "Batch A")!;
    const b = res.selectedClips.find((c) => c.title === "Batch B")!;
    assert.equal(a.judgeSource, "judge");
    assert.equal(a.editorialScore, 85);
    assert.equal(b.judgeSource, "default_fallback");
    assert.equal(b.editorialScore, null);
    assert.equal(res.diagnostics?.funnel.judgeFailedBatches, 1);
  });

  it("6. flags all-zero / out-of-range Judge scores as default_fallback (editorialScore: null, never 60)", async () => {
    const words = buildWordsForSentences(16, 8);

    const callGroq: GroqCallFn = async (_groq, params) => {
      if (params.systemPrompt.includes("compact whole-video profile")) {
        return JSON.stringify({ video_type: "talk", speakers: [], main_topics: [], summary: "" });
      }
      if (params.systemPrompt.includes("Find the strongest standalone moments")) {
        return JSON.stringify({
          candidates: [
            { start_id: "S0001", end_id: "S0005", category: "contrarian", title: "All Zero", why: "Bold claim", opening_quote: "" },
          ],
        });
      }
      return JSON.stringify({
        results: [
          {
            candidate_id: "C1",
            verdict: "keep",
            category: "contrarian",
            hook: 0,
            standalone: 0,
            payoff: 0,
            relevance: 0,
            best_platform: "tiktok",
            reason: "Model echoed 0s.",
          },
        ],
      });
    };

    const res = await runClippingPipelineV2({
      groq: dummyGroq,
      model: "mock-model",
      projectId: "p1-all-zero",
      projectTitle: "Talk",
      lens: "auto",
      customPrompt: null,
      words,
      durationSec: 140,
      skipRemixStage: true,
      callGroq,
      extractJson,
    });

    assert.equal(res.selectedClips.length, 1);
    const clip = res.selectedClips[0]!;
    assert.equal(clip.judgeSource, "default_fallback");
    assert.equal(clip.scoreIsDefault, true);
    assert.equal(clip.editorialScore, null);
    assert.deepEqual(clip.defaultedFields, [
      "hook",
      "standalone",
      "payoff",
      "relevance",
    ]);
    assert.deepEqual(clip.rawRatings, {
      hook: 0,
      standalone: 0,
      payoff: 0,
      relevance: 0,
    });

    // Verify downstream platform fit + edit_data normalization handle unscored null cleanly
    const editData = normalizeClipEditData({
      raw: {
        score: {
          value: null,
          hook: null,
          completeness: null,
          payoff: null,
          relevance: null,
          reason: clip.judgeReason,
          judge_source: clip.judgeSource,
          score_is_default: clip.scoreIsDefault,
          defaulted_fields: clip.defaultedFields,
          raw_ratings: clip.rawRatings,
        },
      },
      startSec: clip.startSec,
      endSec: clip.endSec,
    });
    assert.equal(editData.score?.value, null);
    assert.equal(editData.score?.judge_source, "default_fallback");
    const fit = computePlatformFit({
      durationSec: clip.endSec - clip.startSec,
      score: editData.score,
    });
    assert.ok(Number.isFinite(fit.scores.youtube_shorts));
    assert.ok(Number.isFinite(fit.scores.tiktok));
    assert.ok(Number.isFinite(fit.scores.instagram_reels));
  });

  it("7. distributes long-video selections fairly across early, middle, and late sections", () => {
    const makeCand = (
      id: string,
      section: number,
      startSec: number,
      opts: {
        score: number | null;
        source: "judge" | "judge_partial_default" | "default_fallback";
        category?: "hook" | "advice" | "contrarian" | "story" | "answer";
      },
    ): JudgedCandidate => ({
      id,
      startId: "S0001",
      endId: "S0005",
      startWordIdx: 0,
      endWordIdx: 40,
      startSec,
      endSec: startSec + 45,
      topicIds: [],
      category: opts.category ?? "advice",
      title: `Clip ${id}`,
      why: "Strong moment",
      openingQuote: "",
      text: "Sample text",
      sourceChunkIdx: section,
      verdict: "keep",
      hook: opts.score ? 4 : null,
      standalone: opts.score ? 4 : null,
      payoff: opts.score ? 4 : null,
      relevance: opts.score ? 4 : null,
      bestPlatform: "youtube_shorts",
      judgeReason: "Good",
      editorialScore: opts.score,
      judgeSource: opts.source,
      scoreIsDefault: opts.source !== "judge",
      defaultedFields: opts.source === "default_fallback" ? ["hook", "standalone", "payoff", "relevance"] : [],
    });

    // 4 sections across an 86-minute video, with tied scores across sections plus unscored early clips
    const judged: JudgedCandidate[] = [
      // Section 0 (early): 3 unscored fallbacks + 2 tied scored clips
      makeCand("E1", 0, 60, { score: null, source: "default_fallback" }),
      makeCand("E2", 0, 180, { score: null, source: "default_fallback" }),
      makeCand("E3", 0, 300, { score: 80, source: "judge" }),
      makeCand("E4", 0, 420, { score: 80, source: "judge" }),
      // Section 1 (early-mid): 2 tied scored clips
      makeCand("M1", 1, 1500, { score: 80, source: "judge" }),
      makeCand("M2", 1, 1700, { score: 80, source: "judge" }),
      // Section 2 (late-mid): 2 tied scored clips
      makeCand("L1", 2, 3200, { score: 80, source: "judge" }),
      makeCand("L2", 2, 3500, { score: 80, source: "judge" }),
      // Section 3 (near end of 86-min video): 2 tied scored clips
      makeCand("Z1", 3, 4700, { score: 85, source: "judge" }),
      makeCand("Z2", 3, 4950, { score: 80, source: "judge" }),
    ];

    const selected = selectAutoClipsWithVariety({ judged, maxTotal: 4 });
    assert.equal(selected.length, 4);
    // Zero unscored clips should beat genuinely judged clips
    assert.equal(
      selected.some((c) => c.judgeSource === "default_fallback"),
      false,
    );
    // All 4 sections (0, 1, 2, 3) should be represented rather than bunching in section 0!
    const sections = new Set(selected.map((c) => c.sourceChunkIdx));
    assert.deepEqual([...sections].sort((a, b) => a - b), [0, 1, 2, 3]);
  });
});

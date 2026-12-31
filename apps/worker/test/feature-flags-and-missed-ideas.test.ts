import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type Groq from "groq-sdk";
import type { WordToken } from "@clipstack/shared";
import {
  resolvePipelineFeatureFlags,
  runClippingPipelineV2,
  type GroqCallFn,
} from "../src/processors/pipeline-v2.js";

function buildDistinctSentences(count: number, secPer = 7): WordToken[] {
  const words: WordToken[] = [];
  let cursor = 0;
  for (let i = 0; i < count; i += 1) {
    const toks = [
      `Segment${i + 1}`,
      `value${i * 3 + 1}`,
      "covers",
      `concept${i * 5 + 2}`,
      "with",
      `metric${i + 10}`,
      "result.",
    ];
    const wd = (secPer - 0.5) / toks.length;
    for (const w of toks) {
      words.push({ w, s: Number(cursor.toFixed(3)), e: Number((cursor + wd * 0.85).toFixed(3)) });
      cursor += wd;
    }
    cursor += 0.5;
  }
  return words;
}

const dummyGroq = {} as Groq;
const parse = (raw: string) => JSON.parse(raw);

describe("Feature flags & additive missed-ideas pass", () => {
  it("defaults every feature flag to false", () => {
    const flags = resolvePipelineFeatureFlags();
    assert.deepEqual(flags, {
      largerChunkOverlap: false,
      teaserFilter: false,
      sponsorFilter: false,
      enhancedBoundaryRepair: false,
      singleIdeaJudge: false,
      samePointDedupe: false,
      missedIdeasPass: false,
    });
  });

  it("matches baseline behaviour when all flags are off (legacy judge prompt, no idea map, no coverage pass)", async () => {
    const words = buildDistinctSentences(20, 7);
    let sawSingleIdeaInJudgePrompt = false;
    let sawIdeaMapCall = false;

    const callGroq: GroqCallFn = async (_g, params) => {
      if (params.systemPrompt.includes("compact whole-video profile")) {
        return JSON.stringify({ video_type: "interview", speakers: ["Host", "Guest"], main_topics: ["growth"], summary: "Talk." });
      }
      if (params.systemPrompt.includes("list its MOST IMPORTANT main ideas")) {
        sawIdeaMapCall = true;
        return JSON.stringify({ ideas: [] });
      }
      if (params.systemPrompt.includes("Find the strongest standalone moments")) {
        return JSON.stringify({
          candidates: [
            { start_id: "S0001", end_id: "S0004", category: "advice", title: "Opening Clip", why: "Strong." },
          ],
        });
      }
      if (params.systemPrompt.includes("strict second editor")) {
        sawSingleIdeaInJudgePrompt = params.systemPrompt.includes("single_idea");
        return JSON.stringify({
          results: [
            {
              candidate_id: "C1",
              verdict: "keep",
              category: "advice",
              hook: 4,
              standalone: 5,
              payoff: 4,
              relevance: 5,
              best_platform: "youtube_shorts",
              reason: "Good.",
            },
          ],
        });
      }
      if (params.systemPrompt.includes("checking whether each standalone clip stops TOO EARLY")) {
        return JSON.stringify({ adjustments: [] });
      }
      return JSON.stringify({ titles: [] });
    };

    const res = await runClippingPipelineV2({
      groq: dummyGroq,
      model: "mock",
      projectId: "flags-off",
      projectTitle: "Test",
      lens: "auto",
      customPrompt: null,
      words,
      durationSec: 150,
      skipRemixStage: true,
      callGroq,
      extractJson: parse,
    });

    assert.equal(sawSingleIdeaInJudgePrompt, false);
    assert.equal(sawIdeaMapCall, false);
    assert.equal(res.selectedClips.length, 1);
    assert.equal(res.coverageReport?.length ?? 0, 0);
  });

  it("missed-ideas pass is strictly additive and records coverage + missed reasons", async () => {
    const words = buildDistinctSentences(28, 7);

    const callGroq: GroqCallFn = async (_g, params) => {
      if (params.systemPrompt.includes("compact whole-video profile")) {
        return JSON.stringify({ video_type: "interview", speakers: ["Host", "Guest"], main_topics: ["rules"], summary: "Talk." });
      }
      if (params.systemPrompt.includes("list its MOST IMPORTANT main ideas")) {
        return JSON.stringify({
          ideas: [
            { rank: 1, idea: "Covered opening rule", start_id: "S0001", end_id: "S0004", weight_reason: "named rule" },
            { rank: 2, idea: "Missed framework story", start_id: "S0012", end_id: "S0017", weight_reason: "framework + comparison" },
            { rank: 3, idea: "Too weak to stand alone", start_id: "S0022", end_id: "S0025", weight_reason: "callback" },
          ],
        });
      }
      if (params.systemPrompt.includes("Find the strongest standalone moments")) {
        return JSON.stringify({
          candidates: [
            { start_id: "S0001", end_id: "S0004", category: "hook", title: "Primary Clip", why: "Strong hook." },
          ],
        });
      }
      if (params.systemPrompt.includes("targeted second attempt to build 1 or 2 self-contained")) {
        if (params.userPrompt.includes("Missed framework story")) {
          return JSON.stringify({
            candidates: [
              { start_id: "S0012", end_id: "S0016", category: "story", title: "Added Framework Clip", why: "Standalone story." },
            ],
          });
        }
        return JSON.stringify({
          candidates: [],
          why_missed: "Depends on earlier context; cannot stand alone cleanly.",
        });
      }
      if (params.systemPrompt.includes("strict second editor")) {
        const ids = [...params.userPrompt.matchAll(/--- ([A-Z0-9_]+)/g)].map((m) => m[1]!);
        return JSON.stringify({
          results: ids.map((id) => ({
            candidate_id: id,
            verdict: "keep",
            category: "story",
            hook: 4,
            standalone: 5,
            payoff: 4,
            relevance: 5,
            best_platform: "youtube_shorts",
            reason: "Clear standalone.",
          })),
        });
      }
      if (params.systemPrompt.includes("checking whether each standalone clip stops TOO EARLY")) {
        return JSON.stringify({ adjustments: [] });
      }
      return JSON.stringify({ titles: [] });
    };

    const res = await runClippingPipelineV2({
      groq: dummyGroq,
      model: "mock",
      projectId: "flags-missed-ideas",
      projectTitle: "Test",
      lens: "auto",
      customPrompt: null,
      words,
      durationSec: 210,
      skipRemixStage: true,
      featureFlags: { missedIdeasPass: true },
      callGroq,
      extractJson: parse,
    });

    // Primary clip untouched + 1 additive clip appended
    assert.equal(res.selectedClips.length, 2);
    assert.equal(res.selectedClips[0]!.title, "Primary Clip");
    assert.equal(res.selectedClips[1]!.title, "Added Framework Clip");

    // Coverage report covers all 3 ranked ideas accurately
    assert.equal(res.coverageReport?.length, 3);
    assert.equal(res.coverageReport?.[0]?.status, "covered");
    assert.equal(res.coverageReport?.[0]?.source, "primary");
    assert.equal(res.coverageReport?.[1]?.status, "covered");
    assert.equal(res.coverageReport?.[1]?.source, "missed_ideas_pass");
    assert.equal(res.coverageReport?.[1]?.clipNumber, 2);
    assert.equal(res.coverageReport?.[2]?.status, "missed");
    assert.match(res.coverageReport?.[2]?.reason ?? "", /cannot stand alone/i);
  });
});

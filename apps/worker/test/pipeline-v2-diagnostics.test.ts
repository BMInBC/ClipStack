import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import type Groq from "groq-sdk";
import {
  buildSentenceUnits,
  chunkSentenceUnits,
  computeMaxClipsForDuration,
  type WordToken,
} from "@clipstack/shared";
import { extractJsonObject } from "../src/processors/analyze.js";
import {
  runClippingPipelineV2,
  V2_CHUNK_OVERLAP_SEC,
  V2_MAX_CHUNK_CHARS,
} from "../src/processors/pipeline-v2.js";

const CACHED_86M_PATH =
  "C:\\Users\\USER\\.gemini\\antigravity\\brain\\8f138376-4a0f-4727-b61f-b661d5f943ac\\scratch\\transcript-86m.json";

function loadOrBuildLongTranscript(): { words: WordToken[]; durationSec: number } {
  if (fs.existsSync(CACHED_86M_PATH)) {
    const data = JSON.parse(fs.readFileSync(CACHED_86M_PATH, "utf8")) as {
      words: WordToken[];
    };
    if (Array.isArray(data.words) && data.words.length > 0) {
      return {
        words: data.words,
        durationSec: data.words[data.words.length - 1]!.e,
      };
    }
  }
  // Fallback synthetic 86-minute transcript so test stays portable
  const words: WordToken[] = [];
  let t = 0;
  for (let i = 0; i < 650; i++) {
    const text = `Section thought ${i + 1} explains a practical lesson clearly with a solid takeaway.`;
    for (const w of text.split(/\s+/)) {
      words.push({
        w,
        s: Number(t.toFixed(3)),
        e: Number((t + 0.4).toFixed(3)),
        startMs: Math.round(t * 1000),
        endMs: Math.round((t + 0.4) * 1000),
        granularity: "word",
      });
      t += 0.45;
    }
    t += 2.5;
  }
  return { words, durationSec: t };
}

describe("pipeline-v2 diagnostics, full-video judging, and default-score tracking (0 LLM tokens)", () => {
  it("judges every section's candidates without first-N truncation, flags defaults without inflating, and scales maxClips", async () => {
    const { words, durationSec } = loadOrBuildLongTranscript();
    const sentences = buildSentenceUnits(words);
    const chunks = chunkSentenceUnits(sentences, {
      maxChars: V2_MAX_CHUNK_CHARS,
      overlapSec: V2_CHUNK_OVERLAP_SEC,
    });
    assert.ok(chunks.length >= 4, `Expected multi-chunk long video, got ${chunks.length}`);

    let extractCalls = 0;
    let judgedCandidateIds: string[] = [];

    const mockCallGroq = async (
      _groq: Groq,
      params: { systemPrompt: string; userPrompt: string },
    ): Promise<string> => {
      if (params.systemPrompt.includes("whole-video profile")) {
        return JSON.stringify({
          video_type: "podcast",
          speakers: ["Host", "Guest"],
          main_topics: ["habits", "systems"],
          summary: "Long-form interview on building habits.",
        });
      }
      if (params.systemPrompt.includes("Merge these partial")) {
        return JSON.stringify({
          video_type: "podcast",
          speakers: ["Host", "Guest"],
          main_topics: ["habits", "systems"],
          summary: "Long-form interview on building habits.",
        });
      }
      if (params.systemPrompt.includes("Find the strongest standalone moments")) {
        const idx = extractCalls;
        extractCalls += 1;
        const ch = chunks[idx]!;
        // Pick a valid 20–50s range inside each chunk (including late chunks past halfway!)
        const startSent = ch[2] ?? ch[0]!;
        let endSent = startSent;
        for (let k = 2; k < ch.length; k++) {
          const cand = ch[k]!;
          const dur = cand.endSec - startSent.startSec;
          if (dur >= 22) {
            endSent = cand;
            break;
          }
        }
        return JSON.stringify({
          candidates: [
            {
              start_id: startSent.id,
              end_id: endSent.id,
              category: idx % 2 === 0 ? "advice" : "contrarian",
              title: `Candidate from section ${idx + 1}`,
              why: `Strong point in section ${idx + 1}`,
              opening_quote: startSent.text.slice(0, 60),
            },
          ],
        });
      }
      if (params.systemPrompt.includes("strict second editor")) {
        const matches = [...params.userPrompt.matchAll(/^--- (C\d+)\b/gm)].map(
          (m) => m[1]!,
        );
        judgedCandidateIds.push(...matches);

        const results = matches.map((cid) => {
          const n = Number.parseInt(cid.slice(1), 10);
          if (n === 1) {
            // Simulate missing/invalid scores -> must be flagged as default, NOT inflated
            return {
              candidate_id: cid,
              verdict: "keep",
              hook: 0,
              standalone: "bad",
              payoff: null,
              relevance: undefined,
              reason: "Malformed scores test",
            };
          }
          if (n === 2) {
            // Simulate partial default (1 missing dimension)
            return {
              candidate_id: cid,
              verdict: "keep",
              hook: 4,
              standalone: 4,
              payoff: 4,
              relevance: null,
              reason: "Partial default test",
            };
          }
          if (n === 3) {
            // Weak candidate rejected (must NOT be forced in)
            return {
              candidate_id: cid,
              verdict: "reject",
              hook: 1,
              standalone: 2,
              payoff: 1,
              relevance: 2,
              reason: "Too weak",
            };
          }
          // Later sections get genuinely higher real scores
          const isSecondHalf = n > chunks.length / 2;
          return {
            candidate_id: cid,
            verdict: "keep",
            hook: isSecondHalf ? 5 : 4,
            standalone: isSecondHalf ? 5 : 4,
            payoff: isSecondHalf ? 5 : 4,
            relevance: isSecondHalf ? 5 : 4,
            best_platform: "youtube_shorts",
            reason: isSecondHalf ? "Strong second-half moment" : "Solid first-half moment",
          };
        });
        return JSON.stringify({ results });
      }
      return JSON.stringify({ remixes: [] });
    };

    const result = await runClippingPipelineV2({
      groq: {} as Groq,
      model: "mock",
      projectId: "diag-test-86m",
      projectTitle: "86m test",
      lens: "auto",
      customPrompt: null,
      words,
      durationSec,
      skipRemixStage: true,
      callGroq: mockCallGroq,
      extractJson: extractJsonObject,
    });

    const expectedMax = computeMaxClipsForDuration(durationSec, "auto");
    assert.equal(expectedMax, 15);
    assert.ok(result.diagnostics);
    assert.equal(result.diagnostics.maxClips, expectedMax);
    assert.equal(result.diagnostics.sections.length, chunks.length);
    assert.equal(extractCalls, chunks.length, "Every section must be extracted");
    assert.equal(
      new Set(judgedCandidateIds).size,
      result.diagnostics.funnel.afterDedupe,
      "Every deduped candidate across ALL sections must be judged (no first-N cut-off)",
    );

    // Late second-half high-scoring candidates MUST survive into selected clips
    const pastHalfway = result.selectedClips.filter(
      (c) => c.startSec > durationSec / 2,
    );
    assert.ok(pastHalfway.length > 0, "Expected strong clips past halfway to be selected");
    assert.ok(
      result.selectedClips.length <= expectedMax,
      `Selected ${result.selectedClips.length} exceeded maxClips ${expectedMax}`,
    );

    // Check rejected candidate was not forced in
    assert.ok(!result.selectedClips.some((c) => c.id === "C3"));

    // Check default / partial-default tracking
    const c1 = result.diagnostics.judgeRatings.find((r) => r.id === "C1");
    assert.ok(c1);
    assert.equal(c1.source, "default_fallback");
    assert.equal(c1.scoreIsDefault, true);
    assert.deepEqual(c1.defaultedFields.sort(), [
      "hook",
      "payoff",
      "relevance",
      "standalone",
    ]);

    const c2 = result.diagnostics.judgeRatings.find((r) => r.id === "C2");
    assert.ok(c2);
    assert.equal(c2.source, "judge_partial_default");
    assert.equal(c2.scoreIsDefault, true);
    assert.deepEqual(c2.defaultedFields, ["relevance"]);
  });
});

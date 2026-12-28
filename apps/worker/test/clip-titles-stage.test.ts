import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type Groq from "groq-sdk";
import {
  generateBatchedClipTitles,
  type GroqCallFn,
} from "../src/processors/pipeline-v2.js";

describe("worker batched post-boundary clip title generation", () => {
  it("batches clips into minimal Groq calls and returns 3 options with best preselected", async () => {
    let calls = 0;
    const callGroq: GroqCallFn = async (_groq, params) => {
      calls += 1;
      assert.ok(params.userPrompt.includes("--- S1"));
      assert.ok(params.userPrompt.includes("--- S2"));
      return JSON.stringify({
        titles: [
          {
            id: "S1",
            misheard_fixes: [{ from: "sacramabulation", to: "circumambulation" }],
            curiosity: "Why messy starts actually lead to real progress",
            direct_benefit: "How to beat perfectionism by starting badly",
            story: "Why he stopped waiting to feel ready",
            best_style: "direct_benefit",
          },
          {
            id: "S2",
            misheard_fixes: [{ from: "Jensen Wang", to: "Jensen Huang" }],
            curiosity: "What Jensen Huang says about lowering expectations",
            direct_benefit: "Build resilience instead of chasing comfort",
            story: "The advice Jensen Huang gave Stanford students",
            best_style: "story",
          },
        ],
      });
    };

    const res = await generateBatchedClipTitles({
      groq: {} as Groq,
      model: "mock-model",
      projectId: "proj-titles",
      items: [
        { id: "S1", text: "Perfectionism stops you; sacramabulation means circling your goal." },
        { id: "S2", text: "Jensen Wang told Stanford students he wishes them ample pain." },
      ],
      callGroq,
      extractJson: (raw) => JSON.parse(raw),
    });

    assert.equal(calls, 1);
    assert.equal(res.callsMade, 1);
    assert.equal(
      res.results.get("S1")?.title,
      "How to beat perfectionism by starting badly",
    );
    assert.equal(res.results.get("S1")?.options.selected_style, "direct_benefit");
    assert.equal(
      res.results.get("S2")?.title,
      "The advice Jensen Huang gave Stanford students",
    );
    assert.equal(res.results.get("S2")?.options.selected_style, "story");
  });
});

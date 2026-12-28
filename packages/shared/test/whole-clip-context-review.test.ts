import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WordToken } from "../src/types.js";
import { evaluateWholeClipContextReview } from "../src/context-review.js";

function makeWords(text: string, startSec = 0, wordDur = 0.35, gap = 0.08): WordToken[] {
  let t = startSec;
  return text
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => {
      const s = Number(t.toFixed(3));
      const e = Number((t + wordDur).toFixed(3));
      t += wordDur + gap;
      return {
        w,
        s,
        e,
        startMs: Math.round(s * 1000),
        endMs: Math.round(e * 1000),
        granularity: "word" as const,
      };
    });
}

describe("Step 6: evaluateWholeClipContextReview", () => {
  it("evaluates opening from first segment and closing from last segment across multi-cut clips", () => {
    const words = makeWords(
      "Before context ends cleanly. First cut starts clearly and pauses mid because um second cut finishes the real point. After context follows cleanly.",
    );
    // Find word bounds cleanly
    const firstStart = words.find((w) => w.w === "First")!.s;
    const midEnd = words.find((w) => w.w === "because")!.e;
    const secondStart = words.find((w) => w.w === "second")!.s;
    const secondEnd = words.find((w) => w.w === "point.")!.e;

    const review = evaluateWholeClipContextReview(words, [
      { start_sec: firstStart, end_sec: midEnd }, // internal cut ends mid-sentence on "because"
      { start_sec: secondStart, end_sec: secondEnd }, // final cut ends cleanly on "point."
    ]);

    assert.equal(review.timingValid, true);
    assert.equal(
      review.warnings.some((w) => w.code === "cutoff_end"),
      false,
      "Should NOT warn about internal cut's end when the whole clip finishes cleanly",
    );
  });

  it("flags cutoff_end when the LAST segment ends mid-sentence even if the first segment ended cleanly", () => {
    const words = makeWords(
      "First sentence finishes cleanly. Second segment stops right before",
    );
    const tailExtra = makeWords("the real answer lands.", words[words.length - 1]!.e + 0.05);
    const allWords = [...words, ...tailExtra];

    const seg1Start = allWords[0]!.s;
    const seg1End = allWords.find((w) => w.w === "cleanly.")!.e;
    const seg2Start = allWords.find((w) => w.w === "Second")!.s;
    const seg2End = allWords.find((w) => w.w === "before")!.e;

    const review = evaluateWholeClipContextReview(allWords, [
      { start_sec: seg1Start, end_sec: seg1End },
      { start_sec: seg2Start, end_sec: seg2End },
    ]);

    assert.equal(
      review.warnings.some((w) => w.code === "cutoff_end"),
      true,
      "Expected cutoff_end warning based on the final segment's closing word",
    );
  });
});

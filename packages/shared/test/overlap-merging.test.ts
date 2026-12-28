import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WordToken } from "../src/types.js";
import {
  cleanClipSilencesAndFillers,
  mergeAndNormalizeSegments,
} from "../src/transcript-cleanup.js";

function makeWords(list: Array<{ w: string; s: number; e: number }>): WordToken[] {
  return list.map((x) => ({
    ...x,
    startMs: Math.round(x.s * 1000),
    endMs: Math.round(x.e * 1000),
    granularity: "word" as const,
  }));
}

describe("Step 5: Segment overlap merging & boundary normalization", () => {
  it("merges overlapping or touching padded segments and recomputes word indices", () => {
    const words = makeWords([
      { w: "First", s: 1.0, e: 1.3 },
      { w: "point.", s: 1.35, e: 1.8 },
      { w: "Second", s: 1.9, e: 2.25 },
      { w: "point.", s: 2.3, e: 2.8 },
    ]);

    const merged = mergeAndNormalizeSegments(words, [
      { start_sec: 0.92, end_sec: 1.95 }, // tail padded into "Second"
      { start_sec: 1.85, end_sec: 2.95 }, // overlaps previous segment!
    ]);

    assert.equal(merged.length, 1);
    assert.equal(merged[0]!.start_sec, 0.92);
    assert.equal(merged[0]!.end_sec, 2.95);
    assert.equal(merged[0]!.start_word_idx, 0);
    assert.equal(merged[0]!.end_word_idx, 3);
  });

  it("preserves non-overlapping out-of-order remix segments", () => {
    const words = makeWords([
      { w: "Early", s: 2.0, e: 2.4 },
      { w: "context.", s: 2.45, e: 3.0 },
      { w: "Late", s: 30.0, e: 30.4 },
      { w: "hook.", s: 30.45, e: 31.0 },
    ]);

    const normalized = mergeAndNormalizeSegments(
      words,
      [
        { start_sec: 29.95, end_sec: 31.1 },
        { start_sec: 1.95, end_sec: 3.1 },
      ],
      { preserveOrder: true },
    );

    assert.equal(normalized.length, 2);
    assert.equal(normalized[0]!.start_sec, 29.95);
    assert.equal(normalized[1]!.start_sec, 1.95);
    assert.equal(normalized[0]!.start_word_idx, 2);
    assert.equal(normalized[1]!.start_word_idx, 0);
  });

  it("preserves intentional repeated words and populates word indices on split cuts", () => {
    const words = makeWords([
      { w: "Never", s: 0.0, e: 0.3 },
      { w: "never", s: 0.35, e: 0.65 },
      { w: "quit.", s: 0.7, e: 1.0 },
      { w: "um", s: 1.15, e: 1.45 },
      { w: "Always", s: 1.6, e: 1.95 },
      { w: "ship.", s: 2.0, e: 2.4 },
    ]);

    const cleaned = cleanClipSilencesAndFillers(words, [
      { start_sec: 0.0, end_sec: 2.45 },
    ]);
    assert.equal(cleaned.changed, true);
    assert.equal(cleaned.removedFillers, 1);
    assert.equal(cleaned.segments.length, 2);
    // First segment keeps both "Never" and "never"
    assert.equal(cleaned.segments[0]!.start_word_idx, 0);
    assert.equal(cleaned.segments[0]!.end_word_idx, 2);
    // Second segment starts at "Always" with word indices populated
    assert.equal(cleaned.segments[1]!.start_word_idx, 4);
    assert.equal(cleaned.segments[1]!.end_word_idx, 5);
    assert.ok(cleaned.segments[0]!.end_sec < cleaned.segments[1]!.start_sec);
  });
});

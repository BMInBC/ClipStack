import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WordToken } from "../src/types.js";
import { computePaddedTimesFromIndices } from "../src/boundary-scorer.js";
import {
  findOverlappingWordBoundaries,
  resolveWordTimestampOverlaps,
} from "../src/word-overlaps.js";

function makeWord(w: string, s: number, e: number): WordToken {
  return {
    w,
    s,
    e,
    startMs: Math.round(s * 1000),
    endMs: Math.round(e * 1000),
    granularity: "word",
  };
}

describe("Overlapping word timestamp resolution", () => {
  it("detects overlaps and resolves to the midpoint when no audio override is provided", () => {
    const words = [
      makeWord("but", 10.0, 10.6),
      makeWord("there", 10.2, 10.8),
      makeWord("is", 10.85, 11.1),
    ];

    const found = findOverlappingWordBoundaries(words);
    assert.equal(found.length, 1);
    assert.equal(found[0]!.index, 1);

    const res = resolveWordTimestampOverlaps(words);
    assert.equal(res.overlapCount, 1);
    assert.equal(res.words.length, 3);
    // Exact same order, no words removed
    assert.deepEqual(
      res.words.map((w) => w.w),
      ["but", "there", "is"],
    );
    // Midpoint of [10.2, 10.6] is 10.4
    assert.equal(res.words[0]!.e, 10.4);
    assert.equal(res.words[1]!.s, 10.4);
    assert.equal(res.words[0]!.endMs, 10400);
    assert.equal(res.words[1]!.startMs, 10400);
  });

  it("uses quietest-point audio override when provided and clamps to positive durations", () => {
    const words = [
      makeWord("but", 10.0, 10.6),
      makeWord("there", 10.2, 10.8),
    ];
    const overrides = new Map<number, number>([[1, 10.31]]);
    const res = resolveWordTimestampOverlaps(words, { boundaryOverrides: overrides });

    assert.equal(res.words[0]!.e, 10.31);
    assert.equal(res.words[1]!.s, 10.31);
    assert.ok(res.words[0]!.e > res.words[0]!.s);
    assert.ok(res.words[1]!.e > res.words[1]!.s);
  });

  it("handles extreme chained/degenerate overlaps without zero or negative duration", () => {
    const words = [
      makeWord("minute", 86.5, 86.64),
      makeWord("let", 86.18, 86.86),
      makeWord("us", 86.4, 86.42),
    ];
    const res = resolveWordTimestampOverlaps(words, { minWordDurSec: 0.02 });
    assert.equal(res.words.length, 3);
    assert.deepEqual(
      res.words.map((w) => w.w),
      ["minute", "let", "us"],
    );
    for (let i = 0; i < res.words.length; i += 1) {
      assert.ok(
        res.words[i]!.e > res.words[i]!.s,
        `Word ${i} must have strictly positive duration`,
      );
      if (i > 0) {
        assert.ok(
          res.words[i]!.s >= res.words[i - 1]!.e,
          `Word ${i} start must not precede previous end`,
        );
      }
    }
  });

  it("prevents clip-start padding from stepping back across a resolved boundary", () => {
    const resolved = resolveWordTimestampOverlaps([
      makeWord("but", 10.0, 10.6),
      makeWord("there", 10.2, 10.8),
    ]).words;

    const padded = computePaddedTimesFromIndices(resolved, 1, 1, {
      leadPadSec: 0.15,
      tailPadSec: 0.1,
    });
    assert.ok(
      padded.startSec >= resolved[0]!.e,
      `startSec (${padded.startSec}) must not cross back before prevWord.e (${resolved[0]!.e})`,
    );
  });
});

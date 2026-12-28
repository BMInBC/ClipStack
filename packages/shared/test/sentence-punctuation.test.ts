import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WordToken } from "../src/types.js";
import {
  applyPunctuationRestorationSafely,
  buildSentenceUnits,
  findUnpunctuatedWindows,
} from "../src/pipeline-v2.js";

function makeTimedWords(text: string, startSec = 0, stepSec = 0.35): WordToken[] {
  return text
    .split(/\s+/)
    .filter(Boolean)
    .map((w, i) => {
      const s = Number((startSec + i * stepSec).toFixed(3));
      const e = Number((s + 0.25).toFixed(3));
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

describe("Step 1: Sentence units & sliding-window punctuation restoration", () => {
  it("detects an unpunctuated stretch even when surrounding text is punctuated", () => {
    const punctuatedPrefix =
      "First sentence ends cleanly. Second sentence also ends cleanly. Third sentence ends well. Fourth sentence finishes clearly. Fifth sentence ends right here. Sixth sentence closes cleanly.";
    const unpunctuatedMiddle =
      "then we started testing the system on real customer calls and nobody expected what happened next because every single team member suddenly realized that their old process was wasting three hours every single week on manual editing and repeating the same mistakes over and over until someone finally asked why we never automated this step in the first place";
    const punctuatedSuffix =
      "That lesson changed everything. We kept shipping faster. Every clip landed cleanly. Teams loved the result.";
    const words = makeTimedWords(
      `${punctuatedPrefix} ${unpunctuatedMiddle} ${punctuatedSuffix}`,
    );

    const windows = findUnpunctuatedWindows(words, {
      windowWords: 45,
      strideWords: 30,
      minTerminalMarks: 2,
      minWords: 25,
    });
    assert.ok(windows.length >= 1, "Expected sliding window to catch unpunctuated middle");
    const middleStart = punctuatedPrefix.split(/\s+/).length;
    const middleEnd = middleStart + unpunctuatedMiddle.split(/\s+/).length - 1;
    assert.ok(
      windows.some((w) => w.startWordIdx <= middleEnd && w.endWordIdx >= middleStart),
      "Expected flagged window to overlap the unpunctuated middle",
    );
  });

  it("ignores already-punctuated transcripts", () => {
    const text = Array.from(
      { length: 20 },
      (_, i) => `Sentence number ${i + 1} is short and clear.`,
    ).join(" ");
    const words = makeTimedWords(text);
    const windows = findUnpunctuatedWindows(words);
    assert.equal(windows.length, 0);
  });

  it("applies punctuation restoration when words match identically and keeps timestamps untouched", () => {
    const words = makeTimedWords("we shipped fast nobody expected that result");
    const res = applyPunctuationRestorationSafely(
      words,
      0,
      words.length - 1,
      "We shipped fast. Nobody expected that result!",
    );
    assert.equal(res.applied, true);
    assert.equal(res.words[2]!.w, "fast.");
    assert.equal(res.words[6]!.w, "result!");
    for (let i = 0; i < words.length; i += 1) {
      assert.equal(res.words[i]!.s, words[i]!.s);
      assert.equal(res.words[i]!.e, words[i]!.e);
      assert.equal(res.words[i]!.startMs, words[i]!.startMs);
      assert.equal(res.words[i]!.endMs, words[i]!.endMs);
    }

    const units = buildSentenceUnits(res.words);
    assert.equal(units.length, 2);
    assert.equal(units[0]!.id, "S0001");
    assert.equal(units[0]!.text, "We shipped fast.");
    assert.equal(units[1]!.id, "S0002");
    assert.equal(units[1]!.text, "Nobody expected that result!");
  });

  it("rejects restoration that adds, removes, or reorders words", () => {
    const words = makeTimedWords("we shipped fast today");
    assert.equal(
      applyPunctuationRestorationSafely(words, 0, 3, "We shipped very fast today.").applied,
      false,
    );
    assert.equal(
      applyPunctuationRestorationSafely(words, 0, 3, "We shipped today.").applied,
      false,
    );
    assert.equal(
      applyPunctuationRestorationSafely(words, 0, 3, "Fast we shipped today.").applied,
      false,
    );
  });
});

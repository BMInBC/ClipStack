import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WordToken } from "../src/types.js";
import {
  buildSentenceUnits,
  collectLookaheadSentences,
  detectUnexplainedOpeningReference,
  repairClipOpeningAndEnding,
} from "../src/pipeline-v2.js";

function makeTimedWords(text: string, startSec = 0, wordDur = 0.4, gap = 0.08): WordToken[] {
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

describe("Step 3 & 2: Opening/ending repair & 30s payoff lookahead", () => {
  it("drops a leading filler connector (and/but/so) when the remaining sentence stands cleanly", () => {
    const words = makeTimedWords(
      "Previous sentence ended here. So you should always ship small updates every single week to build trust with customers.",
    );
    const sentences = buildSentenceUnits(words);
    const targetStart = sentences[1]!.startWordIdx;
    const targetEnd = sentences[1]!.endWordIdx;

    const repaired = repairClipOpeningAndEnding(words, sentences, targetStart, targetEnd, {
      minDurationSec: 2,
    });
    assert.equal(repaired.droppedLeadingConnector, true);
    assert.equal(words[repaired.startWordIdx]!.w, "you");
    assert.equal(repaired.flaggedForJudge, false);
  });

  it("does NOT falsely flag self-contained 'this'/'that' openers", () => {
    const w1 = makeTimedWords("Setup. This is how you save five hours every week.");
    assert.equal(
      detectUnexplainedOpeningReference(w1, 1, w1.length - 1),
      null,
    );

    const w2 = makeTimedWords("Setup. That mistake costs teams thousands every quarter.");
    assert.equal(
      detectUnexplainedOpeningReference(w2, 1, w2.length - 1),
      null,
    );

    const w3 = makeTimedWords("Setup. That's why founders quit too early.");
    assert.equal(
      detectUnexplainedOpeningReference(w3, 1, w3.length - 1),
      null,
    );
  });

  it("extends backward up to 3 sentences for unexplained pronouns and flags if still unclear", () => {
    const words = makeTimedWords(
      "Zero background line. He said something else. She agreed right away. It kept getting worse. They finally doubled revenue overnight.",
    );
    const sentences = buildSentenceUnits(words);
    const lastSent = sentences[sentences.length - 1]!;

    const repaired = repairClipOpeningAndEnding(
      words,
      sentences,
      lastSent.startWordIdx,
      lastSent.endWordIdx,
      { maxBackSentences: 3, minDurationSec: 1, maxDurationSec: 180 },
    );

    assert.equal(repaired.extendedBackSentences, 3);
    // Should NOT exceed 3 sentences back even though sentence 0 exists
    assert.equal(repaired.startWordIdx, sentences[1]!.startWordIdx);
    assert.equal(repaired.flaggedForJudge, true);
  });

  it("respects maxDurationSec when extending backward and flags for judge when still unclear", () => {
    const words = makeTimedWords(
      "Long prior sentence explaining Marcus. They changed everything instantly.",
      0,
      2.0,
      0.2,
    );
    const sentences = buildSentenceUnits(words);
    const lastSent = sentences[1]!;
    const repaired = repairClipOpeningAndEnding(
      words,
      sentences,
      lastSent.startWordIdx,
      lastSent.endWordIdx,
      { maxBackSentences: 3, minDurationSec: 1, maxDurationSec: 10 },
    );
    assert.equal(repaired.extendedBackSentences, 0);
    assert.equal(repaired.flaggedForJudge, true);
    assert.ok(repaired.openingFlag?.includes("They"));
  });

  it("collects sentences within the next 30 seconds for payoff lookahead", () => {
    const words: WordToken[] = [];
    let t = 0;
    for (let i = 0; i < 6; i += 1) {
      words.push({
        w: `Sentence${i}.`,
        s: t,
        e: t + 1,
        startMs: t * 1000,
        endMs: (t + 1) * 1000,
        granularity: "word",
      });
      t += 12;
    }
    const sentences = buildSentenceUnits(words);
    const lookahead = collectLookaheadSentences(sentences, 0, 30);
    // Sentences starting at 12s and 24s fall inside [1s, 31s]; 36s is beyond 30s
    assert.equal(lookahead.length, 2);
    assert.equal(lookahead[0]!.id, "S0002");
    assert.equal(lookahead[1]!.id, "S0003");
  });
});

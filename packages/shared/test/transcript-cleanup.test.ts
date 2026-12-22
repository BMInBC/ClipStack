import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cleanClipSilencesAndFillers,
  findTranscriptMatches,
  isFillerWord,
  manualClipCreateSchema,
  type WordToken,
} from "../src/index.js";

function w(text: string, s: number, e: number): WordToken {
  return { w: text, s, e };
}

describe("transcript-cleanup helpers", () => {
  it("detects filler words case-insensitively and ignores punctuation", () => {
    assert.equal(isFillerWord("um"), true);
    assert.equal(isFillerWord("Um,"), true);
    assert.equal(isFillerWord("uh..."), true);
    assert.equal(isFillerWord("ER!"), true);
    assert.equal(isFillerWord("umm"), true);
    assert.equal(isFillerWord("hmm?"), true);
    assert.equal(isFillerWord("hello"), false);
    assert.equal(isFillerWord("umbrella"), false);
  });

  it("removes internal filler words and splits into clean segments", () => {
    const words: WordToken[] = [
      w("We", 1.0, 1.3),
      w("should", 1.3, 1.7),
      w("um", 1.8, 2.2),
      w("uh,", 2.25, 2.65),
      w("ship", 2.7, 3.1),
      w("this", 3.1, 3.4),
      w("er", 3.5, 3.9),
      w("today.", 4.0, 4.5),
    ];

    const result = cleanClipSilencesAndFillers(words, [
      { start_sec: 1.0, end_sec: 4.5 },
    ]);

    assert.equal(result.changed, true);
    assert.equal(result.removedFillers, 3);
    assert.equal(result.removedPauses, 0);
    assert.equal(result.segments.length, 3);
    assert.ok(result.removedSec > 1.0);
    // Keep original ordering and valid positive durations
    for (let i = 0; i < result.segments.length; i += 1) {
      assert.ok(result.segments[i]!.end_sec > result.segments[i]!.start_sec);
      if (i > 0) {
        assert.ok(
          result.segments[i]!.start_sec > result.segments[i - 1]!.end_sec,
        );
      }
    }
  });

  it("removes long pauses (>0.7s) while keeping natural 0.3s pauses intact", () => {
    const words: WordToken[] = [
      w("First", 0.0, 0.5),
      w("point.", 0.5, 1.0),
      // 0.3s natural pause — should stay
      w("Short", 1.3, 1.7),
      w("pause.", 1.7, 2.2),
      // 1.5s dead air — should be cut down with padding
      w("After", 3.7, 4.1),
      w("silence.", 4.1, 4.8),
    ];

    const result = cleanClipSilencesAndFillers(words, [
      { start_sec: 0.0, end_sec: 4.8 },
    ]);

    assert.equal(result.changed, true);
    assert.equal(result.removedFillers, 0);
    assert.equal(result.removedPauses, 1);
    assert.equal(result.segments.length, 2);
    assert.equal(result.segments[0]!.start_sec, 0);
    assert.ok(Math.abs(result.segments[0]!.end_sec - 2.32) < 0.02);
    assert.ok(Math.abs(result.segments[1]!.start_sec - 3.58) < 0.02);
    assert.equal(result.segments[1]!.end_sec, 4.8);
  });

  it("trims leading and trailing dead air and fillers without adding extra segments", () => {
    const words: WordToken[] = [
      w("um", 1.2, 1.6),
      w("Great", 1.8, 2.2),
      w("insight", 2.2, 2.8),
      w("here.", 2.8, 3.2),
      w("uh...", 3.4, 3.9),
    ];

    const result = cleanClipSilencesAndFillers(words, [
      { start_sec: 0.0, end_sec: 5.5 },
    ]);

    assert.equal(result.changed, true);
    assert.equal(result.segments.length, 1);
    assert.equal(result.removedFillers, 2);
    assert.equal(result.removedPauses, 2);
    assert.ok(result.segments[0]!.start_sec >= 1.7);
    assert.ok(result.segments[0]!.end_sec <= 3.35);
  });

  it("combines adjacent filler and long pause cleanly without creating sliver segments", () => {
    const words: WordToken[] = [
      w("Keep", 0.0, 0.5),
      w("this", 0.5, 1.0),
      w("umm...", 1.6, 2.1),
      w("rolling", 2.8, 3.4),
      w("now.", 3.4, 4.0),
    ];

    const result = cleanClipSilencesAndFillers(words, [
      { start_sec: 0.0, end_sec: 4.0 },
    ]);

    assert.equal(result.changed, true);
    assert.equal(result.removedFillers, 1);
    assert.equal(result.removedPauses, 1);
    assert.equal(result.segments.length, 2);
    for (const seg of result.segments) {
      assert.ok(seg.end_sec - seg.start_sec >= 0.2);
    }
  });

  it("respects maxSegments: 20 by keeping the largest time savings", () => {
    const words: WordToken[] = [];
    let t = 0;
    for (let i = 0; i < 28; i += 1) {
      words.push(w(`word${i}`, t, t + 0.5));
      t += 0.5;
      // Make pauses 0..4 noticeably longer (2.5s) than others (0.9s)
      const pause = i < 5 ? 2.5 : 0.9;
      t += pause;
    }
    words.push(w("end.", t, t + 0.6));
    const endSec = t + 0.6;

    const result = cleanClipSilencesAndFillers(
      words,
      [{ start_sec: 0, end_sec: endSec }],
      { maxSegments: 20 },
    );

    assert.equal(result.changed, true);
    assert.ok(result.segments.length <= 20);
    assert.equal(result.segments.length, 20);
    assert.equal(result.removedPauses, 19);
    // All 5 biggest pauses (~2.26s trimmed each) must have been removed
    assert.ok(result.removedSec >= 5 * 2.1);
  });

  it("leaves an all-filler segment untouched so clips are never empty", () => {
    const words: WordToken[] = [
      w("um", 0.1, 0.5),
      w("uh", 0.6, 1.0),
      w("hmm", 1.1, 1.5),
    ];

    const result = cleanClipSilencesAndFillers(words, [
      { start_sec: 0, end_sec: 1.8 },
    ]);

    assert.equal(result.changed, false);
    assert.equal(result.segments.length, 1);
    assert.deepEqual(result.segments[0], { start_sec: 0, end_sec: 1.8 });
  });

  it("preserves multi-segment remix clips and their order", () => {
    const words: WordToken[] = [
      w("Part", 1.0, 1.4),
      w("one.", 1.4, 1.8),
      w("um", 1.9, 2.3),
      w("done.", 2.4, 2.9),
      w("Part", 10.0, 10.4),
      w("two.", 10.4, 10.9),
      // 1.2s pause in segment 2
      w("finish.", 12.1, 12.8),
    ];

    const result = cleanClipSilencesAndFillers(words, [
      { start_sec: 1.0, end_sec: 2.9 },
      { start_sec: 10.0, end_sec: 12.8 },
    ]);

    assert.equal(result.changed, true);
    assert.equal(result.removedFillers, 1);
    assert.equal(result.removedPauses, 1);
    assert.equal(result.segments.length, 4);
    assert.ok(result.segments[1]!.end_sec <= 2.9);
    assert.ok(result.segments[2]!.start_sec >= 10.0);
  });

  it("matches single words (case-insensitive substring) and multi-word phrases", () => {
    const words: WordToken[] = [
      w("Never", 0, 0.4),
      w("stop", 0.4, 0.8),
      w("shipping,", 0.8, 1.3),
      w("creators!", 1.3, 1.9),
      w("Keep", 2.0, 2.4),
      w("shipping", 2.4, 2.9),
      w("daily.", 2.9, 3.4),
    ];

    assert.deepEqual(findTranscriptMatches(words, "SHIP"), [
      { startIndex: 2, endIndex: 2 },
      { startIndex: 5, endIndex: 5 },
    ]);

    assert.deepEqual(findTranscriptMatches(words, "stop ship"), [
      { startIndex: 1, endIndex: 2 },
    ]);

    assert.deepEqual(findTranscriptMatches(words, "  "), []);
    assert.deepEqual(findTranscriptMatches(words, "missing"), []);
  });

  it("validates manualClipCreateSchema bounds", () => {
    const valid = manualClipCreateSchema.safeParse({
      title: "Great quote",
      start_sec: 12.3,
      end_sec: 28.9,
    });
    assert.equal(valid.success, true);

    const tooShort = manualClipCreateSchema.safeParse({
      start_sec: 10,
      end_sec: 10.3,
    });
    assert.equal(tooShort.success, false);
  });
});

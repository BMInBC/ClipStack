import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  generateAssCaptions,
  generateSrtCaptions,
  mergeWordRange,
  remapClipSegmentsForWordEdit,
  renameWordToken,
  setWordRangeHidden,
  splitWordToken,
  type ClipSegment,
  type WordToken,
} from "@clipstack/shared";

const SAMPLE_WORDS: WordToken[] = [
  { w: "founder", s: 10.0, e: 10.4 },
  { w: "of", s: 10.42, e: 10.55 },
  { w: "Nvidia", s: 10.56, e: 10.8 },
  { w: "video", s: 10.82, e: 11.15 },
  { w: "said", s: 11.2, e: 11.5 },
  { w: "today", s: 11.55, e: 11.95 },
];

describe("Word Editing (Step 1: edit, merge, split, hide, boundary remap)", () => {
  it("merges neighboring words keeping first start time and last end time (e.g. 'Nvidia' + 'video' -> 'Nvidia')", () => {
    const res = mergeWordRange(SAMPLE_WORDS, 2, 3, "Nvidia");
    assert.equal(res.changed, true);
    assert.equal(res.words.length, 5);
    assert.equal(res.words[2]!.w, "Nvidia");
    assert.equal(res.words[2]!.s, 10.56);
    assert.equal(res.words[2]!.e, 11.15);
    assert.equal(res.words[3]!.w, "said");
    assert.deepEqual(res.editOp, {
      kind: "merge",
      startIdx: 2,
      endIdx: 3,
      mergedStartSec: 10.56,
      mergedEndSec: 11.15,
    });
  });

  it("remaps clip cut boundaries when a merged word was at a cut start or cut end", () => {
    const merge = mergeWordRange(SAMPLE_WORDS, 2, 3, "Nvidia");
    assert.ok(merge.editOp);

    // Cut 1 ends at idx 2 ("Nvidia", 10.80) and Cut 2 starts at idx 3 ("video", 10.82)
    // Cut 3 is downstream at idx 4..5 ("said today")
    const segs: ClipSegment[] = [
      { start_sec: 10.0, end_sec: 10.8, start_word_idx: 0, end_word_idx: 2 },
      { start_sec: 10.82, end_sec: 11.5, start_word_idx: 3, end_word_idx: 4 },
      { start_sec: 11.2, end_sec: 11.95, start_word_idx: 4, end_word_idx: 5 },
    ];

    const remapped = remapClipSegmentsForWordEdit(segs, merge.editOp!);
    assert.equal(remapped.changed, true);
    // Cut 1 expanded end_sec to cover the merged word's end (11.15)
    assert.equal(remapped.segments[0]!.end_word_idx, 2);
    assert.equal(remapped.segments[0]!.end_sec, 11.15);
    // Cut 2 shifted start_word_idx to 2 and snapped start_sec to merged word's start (10.56), end shifted 4 -> 3
    assert.equal(remapped.segments[1]!.start_word_idx, 2);
    assert.equal(remapped.segments[1]!.start_sec, 10.56);
    assert.equal(remapped.segments[1]!.end_word_idx, 3);
    // Cut 3 shifted indices from 4..5 -> 3..4
    assert.equal(remapped.segments[2]!.start_word_idx, 3);
    assert.equal(remapped.segments[2]!.end_word_idx, 4);
  });

  it("splits a single word into multiple tokens with valid monotonic timestamps and remaps clip indices", () => {
    const split = splitWordToken(SAMPLE_WORDS, 2, "in video");
    assert.equal(split.changed, true);
    assert.equal(split.words.length, 7);
    assert.equal(split.words[2]!.w, "in");
    assert.equal(split.words[3]!.w, "video");
    assert.equal(split.words[2]!.s, 10.56);
    assert.ok(split.words[2]!.e > split.words[2]!.s);
    assert.equal(split.words[3]!.s, split.words[2]!.e);
    assert.equal(split.words[3]!.e, 10.8);

    const segs: ClipSegment[] = [
      { start_sec: 10.0, end_sec: 10.8, start_word_idx: 0, end_word_idx: 2 },
      { start_sec: 11.2, end_sec: 11.95, start_word_idx: 4, end_word_idx: 5 },
    ];
    const remapped = remapClipSegmentsForWordEdit(segs, split.editOp!);
    assert.equal(remapped.changed, true);
    // Cut ending on split word now ends on its last split token (idx 3)
    assert.equal(remapped.segments[0]!.end_word_idx, 3);
    // Downstream cut shifted 4..5 -> 5..6
    assert.equal(remapped.segments[1]!.start_word_idx, 5);
    assert.equal(remapped.segments[1]!.end_word_idx, 6);
  });

  it("hides words from ASS and SRT captions while preserving timestamps and remaining words", () => {
    const hiddenRes = setWordRangeHidden(SAMPLE_WORDS, 3, 3, true);
    assert.equal(hiddenRes.changed, true);
    assert.equal(hiddenRes.words[3]!.hidden, true);
    assert.equal(hiddenRes.words[3]!.s, 10.82);
    assert.equal(hiddenRes.words[3]!.e, 11.15);

    const ass = generateAssCaptions({
      words: hiddenRes.words,
      clipStartSec: 10.0,
      clipEndSec: 11.95,
    });
    const srt = generateSrtCaptions({
      words: hiddenRes.words,
      clipStartSec: 10.0,
      clipEndSec: 11.95,
    });

    assert.ok(ass.includes("Nvidia"));
    assert.ok(!ass.includes("video"));
    assert.ok(srt.includes("Nvidia"));
    assert.ok(!srt.includes("video"));

    // Unhiding restores it cleanly
    const unhidden = setWordRangeHidden(hiddenRes.words, 3, 3, false);
    assert.equal(unhidden.words[3]!.hidden, undefined);
    const srtRestored = generateSrtCaptions({
      words: unhidden.words,
      clipStartSec: 10.0,
      clipEndSec: 11.95,
    });
    assert.ok(srtRestored.includes("video"));
  });

  it("renames a word without altering timestamps or deleting empty input", () => {
    const empty = renameWordToken(SAMPLE_WORDS, 0, "   ");
    assert.equal(empty.changed, false);

    const renamed = renameWordToken(SAMPLE_WORDS, 0, "CEO");
    assert.equal(renamed.changed, true);
    assert.equal(renamed.words[0]!.w, "CEO");
    assert.equal(renamed.words[0]!.s, 10.0);
    assert.equal(renamed.words[0]!.e, 10.4);
  });
});

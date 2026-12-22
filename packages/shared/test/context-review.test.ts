import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generateAssCaptions } from "../src/ass-generator.js";
import {
  buildClipReviewContext,
  computeSentenceExpansionBounds,
  computeWordExpansionBounds,
  evaluateClipContextReview,
  hasModifiedClipBoundaries,
  inspectTranscriptTiming,
  snapManualBoundaryEdit,
} from "../src/context-review.js";
import { generateSrtCaptions } from "../src/srt-generator.js";
import { normalizeClipEditData, updateClipRangeMs } from "../src/timeline.js";
import type { WordToken } from "../src/types.js";

function makeWords(text: string, startSec = 0, stepSec = 0.35): WordToken[] {
  const parts = text.trim().split(/\s+/).filter(Boolean);
  let t = startSec;
  return parts.map((w) => {
    const s = Number(t.toFixed(3));
    const e = Number((t + stepSec * 0.8).toFixed(3));
    t += /[.!?]$/.test(w) ? stepSec + 0.45 : stepSec;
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

describe("Context-Review & Transcript-Driven Boundary Controls", () => {
  it("handles clips with no surrounding context (full-transcript clip)", () => {
    const words = makeWords("Always check your opening hook before publishing.", 0.2);
    const clipStart = words[0]!.s;
    const clipEnd = words[words.length - 1]!.e;

    const ctx = buildClipReviewContext(words, clipStart, clipEnd, {
      contextWindowSec: 10,
      sourceDurationSec: clipEnd + 0.5,
    });

    assert.equal(ctx.hasBeforeContext, false);
    assert.equal(ctx.hasAfterContext, false);
    assert.equal(ctx.selected.words.length, words.length);
    assert.equal(
      computeSentenceExpansionBounds(words, clipStart, clipEnd, "preceding"),
      null,
    );
    assert.equal(
      computeSentenceExpansionBounds(words, clipStart, clipEnd, "following"),
      null,
    );
  });

  it("handles source-start and source-end clips and clamps within source duration", () => {
    const words = makeWords(
      "First sentence starts right at zero. Second sentence is in the middle. Third sentence ends at source end.",
      0,
    );
    const durationSec = words[words.length - 1]!.e;

    // Source-start clip: only first sentence
    const firstEndIdx = words.findIndex((w) => w.w === "zero.");
    const startClipStart = words[0]!.s;
    const startClipEnd = words[firstEndIdx]!.e;
    assert.equal(
      computeSentenceExpansionBounds(words, startClipStart, startClipEnd, "preceding", {
        sourceDurationSec: durationSec,
      }),
      null,
    );
    const expandedForward = computeSentenceExpansionBounds(
      words,
      startClipStart,
      startClipEnd,
      "following",
      { sourceDurationSec: durationSec },
    );
    assert.ok(expandedForward !== null);
    assert.ok(expandedForward.endSec > startClipEnd);
    assert.ok(expandedForward.endSec <= durationSec);

    // Source-end clip: only last sentence
    const lastStartIdx = words.findIndex((w) => w.w === "Third");
    const endClipStart = words[lastStartIdx]!.s;
    const endClipEnd = words[words.length - 1]!.e;
    assert.equal(
      computeSentenceExpansionBounds(words, endClipStart, endClipEnd, "following", {
        sourceDurationSec: durationSec,
      }),
      null,
    );
    const expandedBack = computeSentenceExpansionBounds(
      words,
      endClipStart,
      endClipEnd,
      "preceding",
      { sourceDurationSec: durationSec },
    );
    assert.ok(expandedBack !== null);
    assert.ok(expandedBack.startSec < endClipStart);
    assert.ok(expandedBack.startSec >= 0);
  });

  it("disables precision editing cleanly when timestamps are missing or invalid", () => {
    const empty = inspectTranscriptTiming([]);
    assert.equal(empty.isValid, false);
    assert.equal(empty.granularity, "none");
    assert.ok(empty.reason);

    const brokenWords: WordToken[] = [
      { w: "Bad", s: -1, e: 0.5 },
      { w: "Timing", s: 2.0, e: 1.0 },
      { w: "Data", s: Number.NaN, e: 3.0 },
    ];
    const invalid = inspectTranscriptTiming(brokenWords);
    assert.equal(invalid.isValid, false);
    assert.equal(invalid.granularity, "none");
    assert.ok(invalid.reason);

    assert.equal(snapManualBoundaryEdit(brokenWords, 0, 2), null);
    assert.equal(computeSentenceExpansionBounds(brokenWords, 0, 2, "preceding"), null);
  });

  it("supports segment-only transcripts without inventing word-level precision", () => {
    const segments: WordToken[] = [
      {
        w: "Why did you turn down the deal?",
        s: 0.0,
        e: 2.8,
        startMs: 0,
        endMs: 2800,
        granularity: "segment",
      },
      {
        w: "Because it would have cost me time with my family.",
        s: 3.0,
        e: 6.5,
        startMs: 3000,
        endMs: 6500,
        granularity: "segment",
      },
      {
        w: "However, that only worked because I had savings.",
        s: 6.7,
        e: 10.2,
        startMs: 6700,
        endMs: 10200,
        granularity: "segment",
      },
    ];

    const inspection = inspectTranscriptTiming(segments, "segment");
    assert.equal(inspection.isValid, true);
    assert.equal(inspection.granularity, "segment");

    const review = evaluateClipContextReview(segments, 3.0, 6.5, {
      granularityHint: "segment",
      sourceDurationSec: 12,
    });
    assert.equal(review.granularity, "segment");
    assert.equal(review.needsReview, true);
    assert.ok(review.warnings.some((w) => w.code === "setup_outside_start"));
    assert.ok(review.warnings.some((w) => w.code === "response_or_continuation_start"));
    assert.ok(review.warnings.some((w) => w.code === "qualification_outside_end"));

    const expanded = computeSentenceExpansionBounds(segments, 3.0, 6.5, "preceding", {
      granularityHint: "segment",
      sourceDurationSec: 12,
    });
    assert.deepEqual(expanded, {
      startSec: 0,
      endSec: 6.5,
      startMs: 0,
      endMs: 6500,
    });
  });

  it("flags continuation openings, unresolved references, and shows duration warnings without cutting words", () => {
    const words = makeWords(
      "Did you notice the biggest mistake creators make? Because they ignore that opening hook completely. However, there is an exception when you already have an audience.",
      2.0,
    );
    const startIdx = words.findIndex((w) => w.w === "Because");
    const endIdx = words.findIndex((w) => w.w === "completely.");
    const startSec = words[startIdx]!.s;
    const endSec = words[endIdx]!.e;

    const review = evaluateClipContextReview(words, startSec, endSec, {
      contextWindowSec: 10,
      targetMaxDurationSec: 1, // force duration warning to verify non-destructive behavior
    });

    assert.equal(review.needsReview, true);
    assert.ok(review.warnings.some((w) => w.code === "response_or_continuation_start"));
    assert.ok(review.warnings.some((w) => w.code === "unresolved_reference"));
    assert.ok(review.warnings.some((w) => w.code === "setup_outside_start"));
    assert.ok(review.warnings.some((w) => w.code === "qualification_outside_end"));
    assert.ok(review.durationWarning && review.durationWarning.includes("Full spoken words are preserved"));
  });

  it("preserves original AI bounds across repeated boundary edits, supports reset, and keeps captions synced after text correction", () => {
    const words = makeWords(
      "Setup question here? Most creators edit too slowly. They forget to review clip boundaries. Final takeaway wraps up the point.",
      1.0,
    );
    const origStartIdx = words.findIndex((w) => w.w === "Most");
    const origEndIdx = words.findIndex((w) => w.w === "slowly.");
    const origStartSec = words[origStartIdx]!.s;
    const origEndSec = words[origEndIdx]!.e;

    // 1. Initialize clip with original AI bounds
    let editData = normalizeClipEditData({
      startSec: origStartSec,
      endSec: origEndSec,
      segments: [{ start_sec: origStartSec, end_sec: origEndSec }],
    });
    assert.equal(hasModifiedClipBoundaries(editData), false);

    // 2. Repeated boundary edits (extend forward, then extend backward)
    const step1 = computeSentenceExpansionBounds(
      words,
      editData.source_range.start_ms / 1000,
      editData.source_range.end_ms / 1000,
      "following",
    );
    assert.ok(step1 !== null);
    editData = updateClipRangeMs(editData, step1.startMs, step1.endMs, 0);
    assert.equal(hasModifiedClipBoundaries(editData), true);

    const step2 = computeSentenceExpansionBounds(
      words,
      editData.source_range.start_ms / 1000,
      editData.source_range.end_ms / 1000,
      "preceding",
    );
    assert.ok(step2 !== null);
    editData = updateClipRangeMs(editData, step2.startMs, step2.endMs, 0);
    assert.equal(hasModifiedClipBoundaries(editData), true);

    // Original candidate bounds must remain intact after repeated edits
    assert.equal(editData.original_segments?.[0]?.start_ms, Math.round(origStartSec * 1000));
    assert.equal(editData.original_segments?.[0]?.end_ms, Math.round(origEndSec * 1000));

    // 3. Correct transcript text without changing audio/video timing
    const correctedWords = words.map((t) =>
      t.w === "slowly." ? { ...t, w: "inefficiently." } : t,
    );
    assert.equal(correctedWords[origEndIdx]!.s, words[origEndIdx]!.s);
    assert.equal(correctedWords[origEndIdx]!.e, words[origEndIdx]!.e);

    // 4. Verify exported ASS & SRT captions match the edited boundaries & corrected wording
    const editedStartSec = editData.source_range.start_ms / 1000;
    const editedEndSec = editData.source_range.end_ms / 1000;
    const ass = generateAssCaptions({
      words: correctedWords,
      clipStartSec: editedStartSec,
      clipEndSec: editedEndSec,
    });
    const srt = generateSrtCaptions({
      words: correctedWords,
      clipStartSec: editedStartSec,
      clipEndSec: editedEndSec,
    });

    assert.match(ass, /Setup/);
    assert.match(ass, /inefficiently\./);
    assert.match(ass, /boundaries\./);
    assert.doesNotMatch(ass, /takeaway/);
    assert.match(srt, /inefficiently\./);
    assert.match(srt, /boundaries\./);

    // 5. Reset restores exact original bounds
    const resetEditData = {
      ...editData,
      segments: editData.original_segments!.map((s) => ({ ...s })),
      source_range: { ...editData.original_source_range! },
    };
    assert.equal(hasModifiedClipBoundaries(resetEditData), false);
  });

  it("never disables + Next word when existing tail padding reaches a short following word", () => {
    const words: WordToken[] = [
      { w: "time", s: 470.0, e: 470.3, granularity: "word" },
      { w: "to", s: 470.32, e: 470.45, granularity: "word" },
      { w: "experiment.", s: 470.47, e: 471.0, granularity: "word" },
      // Short word right after padded clip end (471.14)
      { w: "you", s: 471.12, e: 471.14, granularity: "word" },
      { w: "can", s: 471.16, e: 471.35, granularity: "word" },
      { w: "learn.", s: 471.37, e: 471.8, granularity: "word" },
    ];

    const expanded = computeWordExpansionBounds(words, 470.0, 471.14, "following", {
      sourceDurationSec: 600,
    });
    assert.ok(expanded !== null);
    assert.ok(expanded.endSec > 471.14);
  });
});

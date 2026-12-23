import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generateAssCaptions } from "../src/ass-generator.js";
import {
  expandToCompleteSentenceBounds,
  isFalseTerminalPunctuation,
} from "../src/boundary-scorer.js";
import {
  evaluateClipContextReview,
  snapManualBoundaryEdit,
} from "../src/context-review.js";
import { generateSrtCaptions } from "../src/srt-generator.js";
import { normalizeClipEditData } from "../src/timeline.js";
import {
  computeSafeSegmentFadeOut,
  resolveAudibleSegmentEndSec,
} from "../src/transition-review.js";
import type { WordToken } from "../src/types.js";

describe("Ending Preservation & Post-Speech Fade-Out", () => {
  it("never starts an automatic fade-out before the final spoken word finishes", () => {
    const words: WordToken[] = [
      { w: "Always", s: 10.0, e: 10.35, granularity: "word" },
      { w: "finish", s: 10.37, e: 10.72, granularity: "word" },
      { w: "the", s: 10.74, e: 10.86, granularity: "word" },
      { w: "thought.", s: 10.88, e: 11.4, granularity: "word" },
    ];

    // Case 1: Tightly clamped segment (only 80ms after "thought.", inside 120ms vocal tail buffer) -> disables fade completely
    const tightFade = computeSafeSegmentFadeOut(
      words,
      { start_sec: 10.0, end_sec: 11.48 },
      { desiredFadeOutSec: 0.06 },
    );
    assert.equal(tightFade.applyFade, false);
    assert.equal(tightFade.fadeOutDurSec, 0);
    assert.ok(tightFade.fadeOutStartSec >= tightFade.speechEndOffsetSec);

    // Case 2: Moderate post-speech silence (160ms after "thought." = 40ms pure silence after 120ms buffer) -> fades ONLY in last 40ms
    const modFade = computeSafeSegmentFadeOut(
      words,
      { start_sec: 10.0, end_sec: 11.56 },
      { desiredFadeOutSec: 0.06 },
    );
    assert.equal(modFade.applyFade, true);
    assert.equal(modFade.speechEndOffsetSec, 1.4);
    assert.ok(modFade.fadeOutStartSec >= 1.52);
    assert.ok(modFade.fadeOutDurSec <= 0.041);

    // Case 3: Generous post-speech room (320ms after "thought.") -> 60ms fade strictly after 120ms vocal-tail buffer
    const generousFade = computeSafeSegmentFadeOut(
      words,
      { start_sec: 10.0, end_sec: 11.72 },
      { desiredFadeOutSec: 0.06 },
    );
    assert.equal(generousFade.applyFade, true);
    assert.ok(generousFade.fadeOutStartSec >= generousFade.speechEndOffsetSec + 0.12);
    assert.equal(generousFade.fadeOutDurSec, 0.06);
  });

  it("ignores false transcript punctuation (stray periods and abbreviations) and finishes the real sentence", () => {
    const words: WordToken[] = [
      { w: "Dr.", s: 1.0, e: 1.25, granularity: "word" },
      { w: "Smith", s: 1.27, e: 1.55, granularity: "word" },
      { w: "said", s: 1.57, e: 1.78, granularity: "word" },
      { w: "if", s: 1.8, e: 1.92, granularity: "word" },
      { w: "you", s: 1.94, e: 2.08, granularity: "word" },
      { w: "want", s: 2.1, e: 2.32, granularity: "word" },
      { w: "to", s: 2.34, e: 2.44, granularity: "word" },
      // Stray Whisper period followed by lowercase "you" within 0.15s
      { w: "grow.", s: 2.46, e: 2.8, granularity: "word" },
      { w: "you", s: 2.95, e: 3.1, granularity: "word" },
      { w: "must", s: 3.12, e: 3.35, granularity: "word" },
      { w: "ship", s: 3.37, e: 3.62, granularity: "word" },
      { w: "daily.", s: 3.64, e: 4.1, granularity: "word" },
    ];

    assert.equal(isFalseTerminalPunctuation(words, 0), true); // "Dr."
    assert.equal(isFalseTerminalPunctuation(words, 7), true); // "grow." before lowercase "you"
    assert.equal(isFalseTerminalPunctuation(words, 11), false); // "daily." at real end

    const expanded = expandToCompleteSentenceBounds(words, 0, 7);
    assert.equal(expanded.startIdx, 0);
    assert.equal(expanded.endIdx, 11); // finishes on "daily.", not "grow."
  });

  it("flags source-edge incomplete sentences for review instead of fabricating audio", () => {
    const words: WordToken[] = [
      { w: "The", s: 0.5, e: 0.65, granularity: "word" },
      { w: "most", s: 0.67, e: 0.9, granularity: "word" },
      { w: "important", s: 0.92, e: 1.35, granularity: "word" },
      { w: "part", s: 1.37, e: 1.6, granularity: "word" },
      { w: "is", s: 1.62, e: 1.78, granularity: "word" },
      { w: "because", s: 1.8, e: 2.15, granularity: "word" },
    ];

    const review = evaluateClipContextReview(words, 0.5, 2.15, {
      sourceDurationSec: 2.2,
    });
    assert.equal(review.needsReview, true);
    assert.ok(
      review.warnings.some(
        (w) =>
          w.code === "cutoff_end" &&
          w.label.toLowerCase().includes("source video ends mid-sentence"),
      ),
    );
  });

  it("keeps captions and post-speech fade-out aligned with the final endpoint", () => {
    const words: WordToken[] = [
      { w: "Build", s: 5.0, e: 5.3, granularity: "word" },
      { w: "something", s: 5.32, e: 5.75, granularity: "word" },
      { w: "people", s: 5.77, e: 6.08, granularity: "word" },
      { w: "remember.", s: 6.1, e: 6.65, granularity: "word" },
    ];
    const seg = { start_sec: 4.95, end_sec: 6.95 };

    const fade = computeSafeSegmentFadeOut(words, seg, { desiredFadeOutSec: 0.14 });
    assert.equal(fade.applyFade, true);
    assert.ok(fade.fadeOutStartSec >= fade.speechEndOffsetSec);

    const ass = generateAssCaptions({
      words,
      clipStartSec: seg.start_sec,
      clipEndSec: seg.end_sec,
    });
    const srt = generateSrtCaptions({
      words,
      clipStartSec: seg.start_sec,
      clipEndSec: seg.end_sec,
    });
    assert.match(ass, /remember\./);
    assert.match(srt, /remember\./);
  });

  it("excludes an earlier word with the exact same timestamp when start_word_idx targets the second word", () => {
    const words: WordToken[] = [
      { w: "like", s: 12.4, e: 12.6, granularity: "word" },
      { w: "if", s: 12.4, e: 12.6, granularity: "word" },
      { w: "you", s: 12.62, e: 12.8, granularity: "word" },
      { w: "know.", s: 12.82, e: 13.2, granularity: "word" },
    ];
    const seg = {
      start_sec: 12.4,
      end_sec: 13.25,
      start_word_idx: 1, // user explicitly picked "if", not "like"
    };

    const ass = generateAssCaptions({
      words,
      clipStartSec: seg.start_sec,
      clipEndSec: seg.end_sec,
      segments: [seg],
    });
    const srt = generateSrtCaptions({
      words,
      clipStartSec: seg.start_sec,
      clipEndSec: seg.end_sec,
      segments: [seg],
    });

    assert.doesNotMatch(ass, /\blike\b/);
    assert.match(ass, /\bif\b/);
    assert.doesNotMatch(srt, /\blike\b/);
    assert.match(srt, /\bif\b/);

    // Manual Set Start on "if" (index 1) also advances startSec past "like" inside the shared 12.40-12.60 span
    const snapped = snapManualBoundaryEdit(words, 12.4, 13.25, {
      startIdx: 1,
      sourceDurationSec: 20,
    });
    assert.ok(snapped !== null);
    assert.ok(snapped.startSec > 12.45 && snapped.startSec < 12.6);
  });

  it("extends tight segment endings to preserve the final spoken word without leaking the next word", () => {
    const words: WordToken[] = [
      { w: "lot", s: 709.2, e: 709.4, granularity: "word" },
      { w: "of", s: 709.42, e: 709.56, granularity: "word" },
      { w: "worries", s: 709.58, e: 709.98, granularity: "word" },
      { w: "when", s: 710.24, e: 710.45, granularity: "word" },
    ];

    // Legacy tight clip ending only 15ms after "worries"
    const audibleEnd = resolveAudibleSegmentEndSec(
      words,
      { start_sec: 709.2, end_sec: 709.995 },
      { isLastSegment: true, sourceDurationSec: 900 },
    );
    // Extends past 709.995 so "worries" is fully heard, but stops strictly before "when" (710.24)
    assert.ok(audibleEnd >= 710.18);
    assert.ok(audibleEnd <= 710.22);
  });

  it("generates uppercase pop-in ASS animations for viral_pop & punch_pill and preserves split_screen layout", () => {
    const words: WordToken[] = [
      { w: "ship", s: 0.0, e: 0.4, granularity: "word" },
      { w: "daily.", s: 0.42, e: 0.9, granularity: "word" },
    ];
    const viralAss = generateAssCaptions({
      words,
      clipStartSec: 0,
      clipEndSec: 1.0,
      captionPreset: "viral_pop",
    });
    assert.match(viralAss, /\\fscx86\\fscy86\\t\(0,90,\\fscx108\\fscy108\)/);
    assert.match(viralAss, /SHIP/);
    assert.match(viralAss, /DAILY\./);

    const splitEdit = normalizeClipEditData({
      startSec: 10,
      endSec: 30,
      layoutMode: "split_screen",
    });
    assert.equal(splitEdit.output.layout_mode, "split_screen");
  });
});

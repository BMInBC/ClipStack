import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expandToCompleteSentenceBounds } from "../src/boundary-scorer.js";
import {
  computeRestorePauseBounds,
  computeSafeSegmentFadeOut,
  evaluateSegmentTransition,
  getTransitionSettingForJoin,
  isMidWordBoundary,
  normalizeCutTransitions,
  validateClipSegmentsForTransitions,
} from "../src/transition-review.js";
import { buildProjectEditTimeline, normalizeClipEditData } from "../src/timeline.js";
import type { WordToken } from "../src/types.js";

function makeTimedWords(text: string, startSec = 0, stepSec = 0.35): WordToken[] {
  const parts = text.trim().split(/\s+/).filter(Boolean);
  let t = startSec;
  return parts.map((w) => {
    const s = Number(t.toFixed(3));
    const e = Number((t + stepSec * 0.8).toFixed(3));
    t += /[.!?]$/.test(w) ? stepSec + 0.5 : stepSec;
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

describe("Transition-Aware Cut Evaluation & Safe Fallbacks", () => {
  it("detects mid-word cuts when reliable word timings exist and validates segment ordering/bounds", () => {
    const words = makeTimedWords("Creators love clean transitions without clicks.", 1.0);
    const transWord = words.find((w) => w.w === "transitions")!;
    const midWordTime = Number(((transWord.s + transWord.e) / 2).toFixed(3));

    assert.equal(isMidWordBoundary(words, midWordTime)?.w, "transitions");
    assert.equal(isMidWordBoundary(words, transWord.e), null);

    const validation = validateClipSegmentsForTransitions(
      words,
      [
        { start_sec: 1.0, end_sec: midWordTime },
        { start_sec: 2.0, end_sec: 50.0 },
      ],
      { sourceDurationSec: 10 },
    );
    assert.equal(validation.valid, false);
    assert.ok(validation.errors.some((e) => e.includes("exceeds") || e.includes("source duration")));
    assert.deepEqual(validation.midWordCutIndices, [0]);
  });

  it("classifies mid-sentence cuts, missing setup, repeated takes, and distant audio jumps", () => {
    const part1 = makeTimedWords("Most creators cut too early and", 1.0);
    const part2 = makeTimedWords(
      "Why did that happen? Because they never checked the join.",
      30.0,
    );
    const words = [...part1, ...part2];

    const outSeg = { start_sec: part1[0]!.s, end_sec: part1[part1.length - 1]!.e };
    const becauseIdx = part2.findIndex((w) => w.w === "Because");
    const inSeg = {
      start_sec: part2[becauseIdx]!.s,
      end_sec: part2[part2.length - 1]!.e,
    };

    const evalRes = evaluateSegmentTransition(words, outSeg, inSeg, 0, {
      sourceDurationSec: 45,
    });

    assert.equal(evalRes.status, "review");
    assert.ok(evalRes.issues.some((i) => i.code === "mid_sentence_out"));
    assert.ok(evalRes.issues.some((i) => i.code === "missing_setup_in"));
    assert.ok(evalRes.issues.some((i) => i.code === "abrupt_audio_jump"));
    assert.equal(evalRes.recommendedMode, "audio_crossfade");
    assert.ok(evalRes.incomingExcludedBeforeText.includes("happen?"));
  });

  it("classifies repeated takes across adjacent cuts", () => {
    const words = [
      ...makeTimedWords("The first rule is simple.", 1.0),
      ...makeTimedWords("is simple when you start early.", 15.0),
    ];
    const outSeg = { start_sec: words[0]!.s, end_sec: words[4]!.e };
    const inSeg = { start_sec: words[5]!.s, end_sec: words[words.length - 1]!.e };

    const evalRes = evaluateSegmentTransition(words, outSeg, inSeg, 0, {
      sourceDurationSec: 25,
    });
    assert.ok(evalRes.issues.some((i) => i.code === "repeated_take"));
  });

  it("restores a natural breath pause after an outgoing cut without bleeding into the next spoken word", () => {
    const words: WordToken[] = [
      { w: "Pause", s: 1.0, e: 1.4, granularity: "word" },
      { w: "matters.", s: 1.45, e: 1.9, granularity: "word" },
      { w: "Next", s: 2.7, e: 3.0, granularity: "word" },
    ];

    const restored = computeRestorePauseBounds(
      words,
      { start_sec: 1.0, end_sec: 1.92 },
      "end",
      { sourceDurationSec: 10 },
    );
    assert.ok(restored !== null);
    assert.ok(restored.endSec > 2.2);
    assert.ok(restored.endSec <= 2.67); // strictly before "Next" at 2.7
  });

  it("marks transitions as unverified when transcript timing is missing or unreliable", () => {
    const evalRes = evaluateSegmentTransition(
      [],
      { start_sec: 1.0, end_sec: 5.0 },
      { start_sec: 20.0, end_sec: 28.0 },
      0,
    );
    assert.equal(evalRes.status, "unverified");
    assert.equal(evalRes.timingValid, false);
    assert.ok(evalRes.issues.some((i) => i.code === "unreliable_timing"));
    assert.equal(evalRes.recommendedMode, "hard_cut");
  });

  it("normalizes and persists hard_cut vs audio_crossfade settings in EditTimeline", () => {
    const normalized = normalizeCutTransitions(
      [
        { cut_index: 0, mode: "audio_crossfade", crossfade_ms: 95 },
        { cut_index: 1, mode: "hard_cut" },
        { cut_index: 9, mode: "audio_crossfade", crossfade_ms: 500 }, // out of range
      ],
      3,
    );
    assert.deepEqual(normalized, [
      { cut_index: 0, mode: "audio_crossfade", crossfade_ms: 95 },
      { cut_index: 1, mode: "hard_cut" },
    ]);

    const editData = normalizeClipEditData({
      startSec: 1,
      endSec: 30,
      segments: [
        { start_sec: 1, end_sec: 8 },
        { start_sec: 12, end_sec: 20 },
        { start_sec: 24, end_sec: 30 },
      ],
      raw: { transitions: normalized },
    });

    assert.equal(getTransitionSettingForJoin(editData.transitions, 0).mode, "audio_crossfade");
    assert.equal(getTransitionSettingForJoin(editData.transitions, 0).crossfade_ms, 95);
    assert.equal(getTransitionSettingForJoin(editData.transitions, 1).mode, "hard_cut");

    const timeline = buildProjectEditTimeline({
      source: {
        original: "raw/p1/video.mp4",
        proxy: "proxies/p1/proxy.mp4",
        fps: 30,
        durationSec: 60,
        width: 1920,
        height: 1080,
      },
      clips: [
        {
          id: "c1",
          title: "Remix 1",
          start_sec: 1,
          end_sec: 30,
          segments: [
            { start_sec: 1, end_sec: 8 },
            { start_sec: 12, end_sec: 20 },
            { start_sec: 24, end_sec: 30 },
          ],
          layout_mode: "crop_9_16",
          caption_preset: "karaoke_lime",
          edit_data: editData,
        },
      ],
    });
    assert.equal(timeline.clips[0]!.transitions?.[0]?.mode, "audio_crossfade");
  });

  it("never transitions mid-sentence across a mid-sentence breath pause (finishes the idea first)", () => {
    // Speaker takes a 0.52s breath pause mid-sentence after "faster" before finishing "you need to publish daily."
    const words: WordToken[] = [
      { w: "If", s: 1.0, e: 1.15, granularity: "word" },
      { w: "you", s: 1.17, e: 1.32, granularity: "word" },
      { w: "want", s: 1.34, e: 1.55, granularity: "word" },
      { w: "to", s: 1.57, e: 1.68, granularity: "word" },
      { w: "grow", s: 1.7, e: 1.95, granularity: "word" },
      { w: "faster", s: 1.97, e: 2.35, granularity: "word" },
      // 0.52s mid-sentence breath pause before lowercase "you"
      { w: "you", s: 2.87, e: 3.02, granularity: "word" },
      { w: "need", s: 3.04, e: 3.25, granularity: "word" },
      { w: "to", s: 3.27, e: 3.38, granularity: "word" },
      { w: "publish", s: 3.4, e: 3.78, granularity: "word" },
      { w: "daily.", s: 3.8, e: 4.25, granularity: "word" },
      { w: "Next", s: 18.0, e: 18.35, granularity: "word" },
      { w: "point", s: 18.37, e: 18.7, granularity: "word" },
      { w: "matters.", s: 18.72, e: 19.2, granularity: "word" },
    ];

    const fasterIdx = words.findIndex((w) => w.w === "faster");
    const dailyIdx = words.findIndex((w) => w.w === "daily.");

    // Transition evaluator flags cutting on "faster" as mid-sentence even with the 0.52s pause
    const badEval = evaluateSegmentTransition(
      words,
      { start_sec: words[0]!.s, end_sec: words[fasterIdx]!.e },
      { start_sec: 18.0, end_sec: 19.2 },
      0,
    );
    assert.equal(badEval.status, "review");
    assert.ok(badEval.issues.some((i) => i.code === "mid_sentence_out"));

    // Sentence completion expands past the mid-sentence pause to "daily."
    const expanded = expandToCompleteSentenceBounds(words, 0, fasterIdx);
    assert.equal(expanded.startIdx, 0);
    assert.equal(expanded.endIdx, dailyIdx);
  });

  it("honors pinned end_word_idx and actualSpeechEndSec in computeSafeSegmentFadeOut", () => {
    // Reproduces Whisper zero-gap where nextWord.s === lastWord.e and actual speech runs +250ms further
    const words: WordToken[] = [
      { w: "Build", s: 1.0, e: 1.4, granularity: "word" },
      { w: "urgency", s: 1.45, e: 2.0, granularity: "word" },
      { w: "but", s: 2.0, e: 2.9, granularity: "word" },
    ];

    // Segment extended into Whisper-absorbed silence to 2.40s, pinned to "urgency" (idx 1),
    // with measured acoustic speech end at 2.25s.
    const fade = computeSafeSegmentFadeOut(
      words,
      { start_sec: 1.0, end_sec: 2.4, start_word_idx: 0, end_word_idx: 1 },
      { desiredFadeOutSec: 0.06, actualSpeechEndSec: 2.25 },
    );
    // Must anchor after 2.25s (offset 1.25s), NOT latch onto "but" (2.9s) and NOT fade at 2.0s!
    assert.equal(fade.speechEndOffsetSec, 1.25);
    assert.equal(fade.applyFade, true);
    assert.ok(fade.fadeOutStartSec >= 1.29, `Expected fadeOutStartSec >= 1.29, got ${fade.fadeOutStartSec}`);
    assert.equal(fade.fadeOutDurSec, 0.06);

    // If audio stops right at the end (no room after acoustic end + 40ms buffer), fade is disabled
    const noRoom = computeSafeSegmentFadeOut(
      words,
      { start_sec: 1.0, end_sec: 2.28, start_word_idx: 0, end_word_idx: 1 },
      { desiredFadeOutSec: 0.06, actualSpeechEndSec: 2.25 },
    );
    assert.equal(noRoom.applyFade, false);
    assert.equal(noRoom.fadeOutDurSec, 0);
  });
});

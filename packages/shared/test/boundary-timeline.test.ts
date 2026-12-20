import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generateAssCaptions } from "../src/ass-generator.js";
import {
  computePaddedTimesFromIndices,
  expandToCompleteSentenceBounds,
  locatePhraseInWords,
  refineClipBoundaries,
  scoreBoundaryCandidate,
} from "../src/boundary-scorer.js";
import {
  buildProjectEditTimeline,
  normalizeClipEditData,
  updateClipRangeMs,
} from "../src/timeline.js";
import type { WordToken } from "../src/types.js";

describe("Clean Clip Boundary Scorer", () => {
  const sampleWords: WordToken[] = [
    { w: "Yesterday", s: 0.0, e: 0.5 },
    { w: "went", s: 0.52, e: 0.8 },
    { w: "deep.", s: 0.82, e: 1.2 },
    { w: "Most", s: 2.0, e: 2.3 },
    { w: "creators", s: 2.32, e: 2.8 },
    { w: "burn", s: 2.82, e: 3.1 },
    { w: "hours", s: 3.12, e: 3.5 },
    { w: "editing.", s: 3.52, e: 4.1 },
    { w: "And", s: 4.18, e: 4.4 },
    { w: "that", s: 4.42, e: 4.7 },
    { w: "is", s: 4.72, e: 4.9 },
    { w: "why", s: 4.92, e: 5.2 },
    { w: "you", s: 5.22, e: 5.4 },
    { w: "quit", s: 5.42, e: 5.7 },
    { w: "early", s: 5.72, e: 6.0 },
    { w: "and", s: 6.02, e: 6.2 },
  ];

  it("penalizes mid-thought starts and incomplete trailing words", () => {
    const bad = scoreBoundaryCandidate(sampleWords, 8, 15); // starts on "And", ends on "and"
    assert.ok(bad.penalties.some((p) => p.includes("start_mid_thought") || p.includes("start_weak_connector")));
    assert.ok(bad.penalties.some((p) => p.includes("end_dangling_word")));
    assert.ok(bad.score < 0);

    const clean = scoreBoundaryCandidate(sampleWords, 3, 7); // "Most creators burn hours editing."
    assert.equal(clean.penalties.length, 0);
    assert.ok(clean.score > bad.score);
  });

  it("snaps rough cut bounds outward/inward to complete sentence boundaries", () => {
    // Raw start around index 1 ("went"), raw end around index 8 ("And")
    const refined = refineClipBoundaries(sampleWords, 2, 8, {
      searchRadiusWords: 3,
      minDurationSec: 1.0,
    });
    assert.equal(refined.startIdx, 3); // snapped cleanly to "Most" after "deep."
    assert.equal(refined.endIdx, 7); // snapped cleanly back to "editing."
    assert.equal(refined.startMs, 2000);
    assert.equal(refined.endMs, 4100);
  });

  it("penalizes mid-clause particle starts ('out') and 'not' endings, and applies clamped acoustic padding", () => {
    const unpunctuated: WordToken[] = [
      { w: "used", s: 0.6, e: 0.8 },
      { w: "to", s: 0.82, e: 0.98 },
      { w: "put", s: 1.0, e: 1.2 },
      { w: "out", s: 1.22, e: 1.4 },
      { w: "Always", s: 2.0, e: 2.4 },
      { w: "act", s: 2.42, e: 2.7 },
      { w: "not", s: 2.72, e: 2.95 },
      { w: "desperate", s: 2.97, e: 3.45 },
      { w: "Next", s: 4.1, e: 4.4 },
    ];

    const bad = scoreBoundaryCandidate(unpunctuated, 3, 6); // starts "out", ends "not"
    assert.ok(bad.penalties.some((p) => p.includes("start_mid_clause_particle")));
    assert.ok(bad.penalties.some((p) => p.includes("end_dangling_word:not")));

    const refined = refineClipBoundaries(unpunctuated, 3, 6, {
      searchRadiusWords: 2,
      minDurationSec: 0.8,
      leadPadSec: 0.06,
      tailPadSec: 0.22,
    });
    assert.equal(refined.startIdx, 4); // snapped past "out" to "Always"
    assert.equal(refined.endIdx, 7); // snapped past "not" to "desperate"
    assert.equal(refined.startSec, 1.94); // 2.0 - 0.06
    assert.equal(refined.endSec, 3.67); // 3.45 + 0.22 (well before "Next" at 4.1)
  });

  it("penalizes ending before lowercase 'and' or on 'as a result', and locates verbatim phrases", () => {
    const runOn: WordToken[] = [
      { w: "let", s: 10.0, e: 10.2 },
      { w: "me", s: 10.22, e: 10.35 },
      { w: "remind", s: 10.37, e: 10.7 },
      { w: "you", s: 10.72, e: 10.9 },
      { w: "wake", s: 14.0, e: 14.3 },
      { w: "up", s: 14.32, e: 14.5 },
      { w: "and", s: 14.55, e: 14.7 },
      { w: "as", s: 14.72, e: 14.85 },
      { w: "a", s: 14.87, e: 14.95 },
      { w: "result", s: 14.97, e: 15.3 },
      { w: "life", s: 15.35, e: 15.6 },
      { w: "is", s: 15.62, e: 15.75 },
      { w: "ahead", s: 15.77, e: 16.05 },
      { w: "right?", s: 16.07, e: 16.4 },
    ];

    const cutBeforeAnd = scoreBoundaryCandidate(runOn, 0, 5); // "...wake up | and"
    assert.ok(cutBeforeAnd.penalties.some((p) => p.includes("end_continues_into_next_clause:and")));

    const cutOnAsAResult = scoreBoundaryCandidate(runOn, 0, 9); // "...as a result | life"
    assert.ok(cutOnAsAResult.penalties.some((p) => p.includes("end_dangling_phrase:as_a_result")));

    const startIdx = locatePhraseInWords(runOn, "let me remind you", 11.5, "start");
    const endIdx = locatePhraseInWords(runOn, "life is ahead right?", 14.5, "end");
    assert.equal(startIdx, 0);
    assert.equal(endIdx, 13);
  });

  it("pulls back to include setup context when unpunctuated speech has no pause before a mid-clause cut", () => {
    const lead =
      "earlier in the conversation we were talking about discipline and habits and how the little daily choices compound over time into something much bigger than most people expect when they first start out on their own journey";
    const script = `${lead} hustle paying off so when a major bank slid a 13 billion dollar credit line across the table you'd assume he took it but i remember when he told me this story he didn't and he told me why he goes um my nine-year-old daughter she will never see me again if i go back to doing that i already missed my 31 and my 26 year old rolling up because i was so busy working why would i do that no so he turned down 13 billion because he'd he'd already done the math on what it would actually cost him and the cost you know wasn't money it was his life i don't think most people ever do this they spend years optimizing for a number in the bank account. and they've never thought about why that number`;
    const tokens = script.split(" ");
    const words: WordToken[] = tokens.map((w, i) => ({
      w,
      s: Number((i * 0.24).toFixed(2)),
      e: Number((i * 0.24 + 0.2).toFixed(2)),
    }));

    const startIdx = tokens.indexOf("you'd");
    const endIdx = tokens.indexOf("account.");
    assert.ok(startIdx > 0 && endIdx > startIdx);

    // The cut at "you'd assume" has no punctuation or pause before it, but it
    // depends on the preceding "so when a major bank ..." setup.
    const expanded = expandToCompleteSentenceBounds(words, startIdx, endIdx, {
      maxBackWords: 26,
      maxForwardWords: 32,
    });
    assert.equal(expanded.startIdx, tokens.indexOf("so"));
    assert.equal(expanded.endIdx, endIdx);
  });

  it("expands mid-clause cuts forward to complete the spoken thought and applies tight internal stitch padding", () => {
    const story: WordToken[] = [
      { w: "Most", s: 10.0, e: 10.3 },
      { w: "founders", s: 10.32, e: 10.75 },
      { w: "waste", s: 10.77, e: 11.05 },
      { w: "time", s: 11.07, e: 11.35 },
      { w: "and", s: 11.37, e: 11.52 },
      { w: "as", s: 11.54, e: 11.68 },
      { w: "a", s: 11.7, e: 11.78 },
      { w: "result", s: 11.8, e: 12.15 },
      { w: "they", s: 12.17, e: 12.38 },
      { w: "lose", s: 12.4, e: 12.68 },
      { w: "key", s: 12.7, e: 12.92 },
      { w: "opportunities.", s: 12.94, e: 13.65 },
      { w: "Next", s: 14.2, e: 14.5 },
    ];

    // Ends abruptly on "they" (index 8) after "and as a result"
    const expanded = expandToCompleteSentenceBounds(story, 0, 8);
    assert.equal(expanded.startIdx, 0);
    assert.equal(expanded.endIdx, 11); // finishes on "opportunities."

    // Internal remix cut gets snappy 40ms tail instead of 220ms silence
    const internalCut = computePaddedTimesFromIndices(story, expanded.startIdx, expanded.endIdx, {
      leadPadSec: 0.02,
      tailPadSec: 0.04,
    });
    assert.equal(internalCut.startSec, 9.98);
    assert.equal(internalCut.endSec, 13.69);
  });

  it("rejects ending on a comma before a lowercase continuation ('account, [pause] and ...') and extends to the period", () => {
    const tokens =
      "earlier in the conversation we talked about discipline and daily habits compounding into something much bigger than most people expect when they see the hustle paying off so when a major bank slid a 1.3 billion dollar credit line across the table you'd assume he took it but i remember when he told me this story he didn't and he turned it down because he'd done the math on what it would actually cost him. They spend years optimizing for a number in the bank account, and they've never thought about why that number. And so they're chasing a finish line".split(
        " ",
      );
    const words: WordToken[] = [];
    let t = 0;
    for (const w of tokens) {
      words.push({ w, s: Number(t.toFixed(2)), e: Number((t + 0.2).toFixed(2)) });
      // Add realistic breath pauses: 0.32s before "you'd" and 0.50s after "account,"
      if (w === "table") t += 0.52;
      else if (w === "account,") t += 0.7;
      else t += 0.24;
    }

    const startIdx = tokens.indexOf("you'd");
    const endIdx = tokens.indexOf("account,");
    const bad = scoreBoundaryCandidate(words, startIdx, endIdx);
    assert.ok(bad.penalties.includes("start_mid_sentence"));
    assert.ok(bad.penalties.includes("end_on_clause_punctuation"));
    assert.ok(bad.penalties.includes("end_continues_into_next_clause:and"));

    const expanded = expandToCompleteSentenceBounds(words, startIdx, endIdx, {
      maxBackWords: 26,
      maxForwardWords: 32,
    });
    assert.equal(expanded.startIdx, tokens.indexOf("so"));
    assert.equal(expanded.endIdx, tokens.indexOf("number."));
  });

  it("pulls back from weak-connector starts ('Because ...') and expands unresolved setup endings ('Here's why.')", () => {
    const tokens =
      "Most creators quit early. Because they chase views instead of trust. Here's why. Trust compounds every single week when you publish consistently.".split(
        " ",
      );
    const words: WordToken[] = [];
    let t = 0;
    for (const w of tokens) {
      words.push({ w, s: Number(t.toFixed(2)), e: Number((t + 0.2).toFixed(2)) });
      t += w.endsWith(".") ? 0.72 : 0.25;
    }

    const startIdx = tokens.indexOf("Because");
    const endIdx = tokens.indexOf("why.");
    const bad = scoreBoundaryCandidate(words, startIdx, endIdx);
    assert.ok(bad.penalties.some((p) => p.startsWith("start_weak_connector:because")));
    assert.ok(bad.penalties.some((p) => p.startsWith("end_unresolved_setup:")));

    const expanded = expandToCompleteSentenceBounds(words, startIdx, endIdx, {
      maxBackWords: 12,
      maxForwardWords: 18,
    });
    assert.equal(expanded.startIdx, tokens.indexOf("Most"));
    assert.equal(expanded.endIdx, tokens.indexOf("consistently."));
  });
});

describe("Unified EditTimeline JSON & Brand Kit Style Resolution", () => {
  it("stores per-aspect normalized crops, score, and updates only start_ms/end_ms cleanly", () => {
    const initial = normalizeClipEditData({
      startSec: 10,
      endSec: 25,
      score: {
        value: 86,
        hook: 8.8,
        completeness: 8.5,
        payoff: 8.5,
        reason: "Clear hook and crisp payoff.",
      },
      layoutMode: "crop_9_16",
      xOffsetRatio: 0.42,
      captionPreset: "brand_sea_blue",
    } as never);

    assert.deepEqual(initial.source_range, { start_ms: 10000, end_ms: 25000 });
    assert.deepEqual(initial.reframe.crops["9:16"], { x: 0.42, y: 0.5 });
    assert.deepEqual(initial.reframe.crops["1:1"], { x: 0.42, y: 0.5 });
    assert.deepEqual(initial.reframe.crops["16:9"], { x: 0.5, y: 0.5 });
    assert.equal(initial.captions.style_id, "brand_sea_blue");

    const trimmed = updateClipRangeMs(initial, 12500, 22400);
    assert.deepEqual(trimmed.source_range, { start_ms: 12500, end_ms: 22400 });
    assert.deepEqual(trimmed.segments, [{ start_ms: 12500, end_ms: 22400 }]);
    assert.equal(trimmed.captions.style_id, "brand_sea_blue");

    const timeline = buildProjectEditTimeline({
      source: {
        original: "raw/p1/video.mp4",
        proxy: "proxies/p1/proxy.mp4",
        fps: 30,
        durationSec: 120,
        width: 1920,
        height: 1080,
      },
      words: [
        { w: "Clean", s: 12.6, e: 13.0 },
        { w: "thought.", s: 13.0, e: 13.6 },
      ],
      clips: [
        {
          id: "c1",
          title: "Clip 1",
          start_sec: 12.5,
          end_sec: 22.4,
          layout_mode: "crop_9_16",
          crop_config: { xOffsetRatio: 0.42, autoTrack: true },
          caption_preset: "brand_sea_blue",
          edit_data: {
            ...trimmed,
            score: {
              value: 86,
              hook: 8.8,
              completeness: 8.5,
              payoff: 8.5,
              reason: "Strong opener.",
            },
          },
        },
      ],
    });

    assert.equal(timeline.version, "1.0");
    assert.equal(timeline.source.fps, 30);
    assert.equal(timeline.source.duration_ms, 120000);
    assert.equal(timeline.clips.length, 1);
    assert.equal(timeline.clips[0]!.captions.words.length, 2);
    assert.equal(timeline.clips[0]!.score?.value, 86);
  });

  it("applies custom Brand Kit caption presets via style_id and scales for 720p/4K", () => {
    const words: WordToken[] = [
      { w: "Hello", s: 0.0, e: 0.4 },
      { w: "world", s: 0.4, e: 0.8 },
    ];

    const ass720 = generateAssCaptions({
      words,
      clipStartSec: 0,
      clipEndSec: 1,
      captionPreset: "brand_blue",
      playResX: 720,
      playResY: 1280,
      brandKit: {
        fontName: "Inter",
        fontSize: 60,
        primaryHex: "#C8F542",
        secondaryHex: "#FFFFFF",
        outlineHex: "#000000",
        marginV: 300,
        wordsPerLine: 4,
        voiceSamples: [],
        customStyles: [
          {
            id: "brand_blue",
            label: "Sea Blue",
            fontName: "Geist",
            fontSize: 72,
            primaryHex: "#1F84DB",
            secondaryHex: "#E8F4FC",
            outlineHex: "#062842",
            borderStyle: 1,
          },
        ],
      },
    });

    assert.match(ass720, /PlayResX: 720/);
    assert.match(ass720, /PlayResY: 1280/);
    assert.match(ass720, /Style: Default,Geist,48,&H00DB841F,&H00FCF4E8,&H00422806/);
  });
});

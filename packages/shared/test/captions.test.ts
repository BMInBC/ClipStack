import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatAssTimestamp,
  generateAssCaptions,
  hexToAssColor,
  sliceAndRebaseWords,
} from "../src/ass-generator.js";
import {
  formatSrtTimestamp,
  generateSrtCaptions,
} from "../src/srt-generator.js";
import type { WordToken } from "../src/types.js";

describe("ASS color and timestamp helpers", () => {
  it("converts #RRGGBB to &HAABBGGRR correctly", () => {
    assert.equal(hexToAssColor("#C8F542"), "&H0042F5C8");
    assert.equal(hexToAssColor("#0a2a12", "80"), "&H80122A0A");
    assert.equal(hexToAssColor("#FFFFFF"), "&H00FFFFFF");
  });

  it("formats ASS timestamps to H:MM:SS.CC", () => {
    assert.equal(formatAssTimestamp(0), "0:00:00.00");
    assert.equal(formatAssTimestamp(12.345), "0:00:12.35");
    assert.equal(formatAssTimestamp(3661.05), "1:01:01.05");
  });
});

describe("Word slicing and rebasing", () => {
  const sampleWords: WordToken[] = [
    { w: "Before", s: 5.0, e: 5.4 },
    { w: "Turn", s: 10.0, e: 10.35 },
    { w: "one", s: 10.55, e: 10.8 },
    { w: "video", s: 10.8, e: 11.2 },
    { w: "into", s: 11.5, e: 11.8 },
    { w: "clips", s: 11.8, e: 12.2 },
    { w: "After", s: 20.0, e: 20.5 },
  ];

  it("rebases overlapping words to 0.000 and excludes out-of-range tokens", () => {
    const rebased = sliceAndRebaseWords(sampleWords, 10.0, 12.0);
    assert.equal(rebased.length, 5);
    assert.deepEqual(rebased[0], { w: "Turn", s: 0, e: 0.35 });
    assert.deepEqual(rebased[4], { w: "clips", s: 1.8, e: 2.0 });
  });
});

describe("generateAssCaptions", () => {
  it("generates karaoke \\k tags with inter-word gap tracking and Brand Kit colors", () => {
    const words: WordToken[] = [
      { w: "Turn", s: 10.0, e: 10.35 },
      { w: "one", s: 10.65, e: 10.95 }, // 0.30s gap -> {\k30}
      { w: "video", s: 10.95, e: 11.35 },
    ];

    const ass = generateAssCaptions({
      words,
      clipStartSec: 10.0,
      clipEndSec: 12.0,
      brandKit: {
        fontName: "Inter",
        fontSize: 64,
        primaryHex: "#C8F542",
        secondaryHex: "#FFFFFF",
        outlineHex: "#000000",
        marginV: 340,
        wordsPerLine: 4,
      },
      captionPreset: "karaoke_lime",
    });

    assert.match(ass, /PlayResX: 1080/);
    assert.match(ass, /PlayResY: 1920/);
    assert.match(ass, /Style: Default,Inter,64,&H0042F5C8,&H00FFFFFF,&H00000000/);
    assert.match(
      ass,
      /Dialogue: 0,0:00:00\.00,0:00:01\.35,Default,,0,0,0,,\{\\k35\}Turn \{\\k30\}\{\\k30\}one \{\\k40\}video/,
    );
  });

  it("shifts captions earlier with timingOffsetSec, clamps line ends against next line, and avoids centisecond drift", () => {
    const words: WordToken[] = [
      { w: "you'd", s: 0.04, e: 0.24 },
      { w: "assume", s: 0.245, e: 0.505 },
      { w: "he", s: 0.51, e: 0.65 },
      { w: "took", s: 0.655, e: 0.9 },
      { w: "it", s: 0.9, e: 1.1 },
    ];

    const ass = generateAssCaptions({
      words,
      clipStartSec: 0,
      clipEndSec: 1.5,
      brandKit: { wordsPerLine: 2 },
      timingOffsetSec: -0.08,
    });

    // First line shifts to 0.00 and clamps end against line 2 start (0.51 - 0.08 = 0.43)
    // 0.245 - 0.08 = 0.165 rounds to 17cs (1cs gap after 16cs); 0.505 - 0.08 = 0.425 rounds to 43cs (26cs dur)
    assert.match(ass, /Dialogue: 0,0:00:00\.00,0:00:00\.43,Default,,0,0,0,,\{\\k16\}you'd \{\\k1\}\{\\k26\}assume/);
    assert.match(ass, /Dialogue: 0,0:00:00\.43,0:00:00\.82,Default,,0,0,0,,\{\\k14\}he \{\\k25\}took/);
    assert.match(ass, /Dialogue: 0,0:00:00\.82,0:00:01\.02,Default,,0,0,0,,\{\\k20\}it/);
  });
});

describe("generateSrtCaptions", () => {
  it("formats SRT timestamps and chunks words cleanly", () => {
    assert.equal(formatSrtTimestamp(0), "00:00:00,000");
    assert.equal(formatSrtTimestamp(65.432), "00:01:05,432");

    const words: WordToken[] = [
      { w: "Build", s: 30.0, e: 30.4 },
      { w: "once,", s: 30.4, e: 30.8 },
      { w: "publish", s: 31.0, e: 31.5 },
      { w: "everywhere.", s: 31.5, e: 32.1 },
    ];

    const srt = generateSrtCaptions({
      words,
      clipStartSec: 30.0,
      clipEndSec: 33.0,
      wordsPerLine: 2,
    });

    const expected = [
      "1",
      "00:00:00,000 --> 00:00:00,800",
      "Build once,",
      "",
      "2",
      "00:00:01,000 --> 00:00:02,100",
      "publish everywhere.",
      "",
    ].join("\n");

    assert.equal(srt, expected);
  });

  it("rebases multi-segment stitched clips seamlessly across non-contiguous segments", () => {
    const words: WordToken[] = [
      { w: "First", s: 10.0, e: 10.5 },
      { w: "cut.", s: 10.5, e: 11.0 },
      { w: "Skipped", s: 25.0, e: 25.6 },
      { w: "Second", s: 40.0, e: 40.4 },
      { w: "cut.", s: 40.4, e: 41.0 },
    ];

    const segments = [
      { start_sec: 10.0, end_sec: 12.0 },
      { start_sec: 40.0, end_sec: 42.0 },
    ];

    const ass = generateAssCaptions({
      words,
      clipStartSec: 10.0,
      clipEndSec: 42.0,
      segments,
      brandKit: { wordsPerLine: 2 },
    });

    assert.match(
      ass,
      /Dialogue: 0,0:00:00\.00,0:00:01\.00,Default,,0,0,0,,\{\\k50\}First \{\\k50\}cut\./,
    );
    assert.match(
      ass,
      /Dialogue: 0,0:00:02\.00,0:00:03\.00,Default,,0,0,0,,\{\\k40\}Second \{\\k60\}cut\./,
    );
    assert.doesNotMatch(ass, /Skipped/);

    const srt = generateSrtCaptions({
      words,
      clipStartSec: 10.0,
      clipEndSec: 42.0,
      segments,
      wordsPerLine: 2,
    });

    assert.equal(
      srt,
      [
        "1",
        "00:00:00,000 --> 00:00:01,000",
        "First cut.",
        "",
        "2",
        "00:00:02,000 --> 00:00:03,000",
        "Second cut.",
        "",
      ].join("\n"),
    );
  });
});

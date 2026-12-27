import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_BRAND_KIT,
  type ClipSegment,
  type WordToken,
} from "@clipstack/shared";
import {
  buildRenderCaptions,
  RENDER_CAPTION_TIMING_OFFSET_SEC,
} from "../src/processors/render.js";

function parseAssDialogues(ass: string): Array<{
  startSec: number;
  endSec: number;
  text: string;
}> {
  return ass
    .split(/\r?\n/)
    .filter((line) => line.startsWith("Dialogue:"))
    .map((line) => {
      const parts = line.split(",");
      const start = parts[1]!;
      const end = parts[2]!;
      const rawText = parts.slice(9).join(",");
      const text = rawText.replace(/\{[^}]*\}/g, "").trim();
      const toSec = (ts: string) => {
        const [h, m, s] = ts.split(":");
        return Number(h) * 3600 + Number(m) * 60 + Number(s);
      };
      return { startSec: toSec(start), endSec: toSec(end), text };
    });
}

function parseSrtCues(srt: string): Array<{
  startSec: number;
  endSec: number;
  text: string;
}> {
  return srt
    .trim()
    .split(/\r?\n\r?\n/)
    .filter(Boolean)
    .map((block) => {
      const lines = block.split(/\r?\n/);
      const [start, end] = lines[1]!.split(" --> ");
      const toSec = (ts: string) => {
        const [hms, ms] = ts!.split(",");
        const [h, m, s] = hms!.split(":");
        return Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;
      };
      return {
        startSec: toSec(start!),
        endSec: toSec(end!),
        text: lines.slice(2).join(" ").trim(),
      };
    });
}

describe("worker ASS/SRT caption generation after audio-aware boundaries", () => {
  it("generates ASS and SRT with identical audio-aware boundaries, timing offset, and user caption edits", () => {
    // Words include a user caption edit ("ClipStack" corrected from ASR "clip stack")
    const words: WordToken[] = [
      { w: "Welcome", s: 10.2, e: 10.7 },
      { w: "to", s: 10.75, e: 10.95 },
      { w: "ClipStack", s: 11.0, e: 11.6 },
      { w: "today.", s: 11.65, e: 12.15 },
      // Second cut later in the video
      { w: "Ship", s: 30.3, e: 30.7 },
      { w: "faster", s: 30.75, e: 31.2 },
      { w: "every", s: 31.25, e: 31.6 },
      { w: "week.", s: 31.65, e: 32.1 },
    ];

    // Cut 1 was extended from 12.15 -> 12.50 by audio-aware boundary resolution
    const finalizedSegments: ClipSegment[] = [
      { start_sec: 10.0, end_sec: 12.5, start_word_idx: 0, end_word_idx: 3 },
      { start_sec: 30.0, end_sec: 32.4, start_word_idx: 4, end_word_idx: 7 },
    ];

    const { ass, srt } = buildRenderCaptions({
      words,
      segments: finalizedSegments,
      brandKit: { ...DEFAULT_BRAND_KIT, wordsPerLine: 4 },
      captionPreset: "karaoke_lime",
      playResX: 1080,
      playResY: 1920,
    });

    const assLines = parseAssDialogues(ass);
    const srtCues = parseSrtCues(srt);

    assert.equal(assLines.length, 2);
    assert.equal(srtCues.length, 2);

    // User-edited word is preserved in both ASS and SRT
    assert.equal(assLines[0]!.text, "Welcome to ClipStack today.");
    assert.equal(srtCues[0]!.text, "Welcome to ClipStack today.");
    assert.equal(assLines[1]!.text, "Ship faster every week.");
    assert.equal(srtCues[1]!.text, "Ship faster every week.");

    // Cut 1 starts at (10.2 - 10.0) + (-0.08) = 0.12s
    const expectedCut1Start = 0.2 + RENDER_CAPTION_TIMING_OFFSET_SEC;
    assert.ok(Math.abs(assLines[0]!.startSec - expectedCut1Start) <= 0.01);
    assert.ok(Math.abs(srtCues[0]!.startSec - expectedCut1Start) <= 0.005);

    // Cut 2 starts after Cut 1's audio-extended duration (2.5s): 2.5 + 0.3 - 0.08 = 2.72s
    const expectedCut2Start = 2.5 + 0.3 + RENDER_CAPTION_TIMING_OFFSET_SEC;
    assert.ok(Math.abs(assLines[1]!.startSec - expectedCut2Start) <= 0.01);
    assert.ok(Math.abs(srtCues[1]!.startSec - expectedCut2Start) <= 0.005);

    // ASS and SRT agree on every cue start and end within centisecond rounding (10ms)
    for (let i = 0; i < assLines.length; i++) {
      assert.ok(
        Math.abs(assLines[i]!.startSec - srtCues[i]!.startSec) <= 0.01,
        `Line ${i} start mismatch: ASS=${assLines[i]!.startSec} SRT=${srtCues[i]!.startSec}`,
      );
      assert.ok(
        Math.abs(assLines[i]!.endSec - srtCues[i]!.endSec) <= 0.01,
        `Line ${i} end mismatch: ASS=${assLines[i]!.endSec} SRT=${srtCues[i]!.endSec}`,
      );
    }
  });
});

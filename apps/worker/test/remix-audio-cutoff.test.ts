import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  computeSafeSegmentFadeIn,
  generateAssCaptions,
  generateSrtCaptions,
  getSegmentsTotalDuration,
  resolveAudibleSegmentEndSec,
  type WordToken,
} from "@clipstack/shared";
import { resolveAudioAwareSegments } from "../src/audio-boundaries.js";
import { buildDynamicCropXExpr } from "../src/face-tracker.js";
import { runFfmpeg, runFfprobe } from "../src/ffmpeg.js";
import { buildRenderFfmpegArgs } from "../src/processors/render.js";

/**
 * Decodes full mono 16kHz float32 PCM (no -ss keyframe snapping) and measures
 * exact RMS dB in [startSec, endSec].
 */
function measureRmsDb(filePath: string, startSec: number, endSec: number): number {
  const res = spawnSync(
    "ffmpeg",
    [
      "-v", "error",
      "-i", filePath,
      "-vn",
      "-ac", "1",
      "-ar", "16000",
      "-f", "f32le",
      "pipe:1",
    ],
    { maxBuffer: 50 * 1024 * 1024 },
  );
  assert.equal(res.status, 0, `PCM extract failed: ${res.stderr?.toString()}`);
  const samples = new Float32Array(
    res.stdout.buffer,
    res.stdout.byteOffset,
    Math.floor(res.stdout.byteLength / 4),
  );
  const sIdx = Math.max(0, Math.floor(startSec * 16000));
  const eIdx = Math.min(samples.length, Math.ceil(endSec * 16000));
  if (eIdx <= sIdx) return -99;
  let sum = 0;
  for (let i = sIdx; i < eIdx; i++) sum += samples[i]! * samples[i]!;
  const rms = Math.sqrt(sum / (eIdx - sIdx));
  return rms > 1e-9 ? Number((20 * Math.log10(rms)).toFixed(1)) : -99;
}

describe("Multi-cut Remix Audio Cutoff Fixes", () => {
  const workDir = path.join(os.tmpdir(), `clipstack-audio-cutoff-test-${Date.now()}`);
  // Source A (early Whisper timestamp + hidden pause, reproducing b5e83cb5 Cut 1 & Cut 3):
  //   0.00..2.25s  440Hz speech tone ("urgency" ends acoustically at 2.25s, Whisper says 2.00s!)
  //   2.25..2.75s  500ms pure silence
  //   2.75..3.50s  880Hz next-word tone ("but" starts acoustically at 2.75s, Whisper says 2.00s!)
  //   3.50..5.25s  440Hz speech tone (Cut 2 "result" ends acoustically at 5.25s, Whisper says 5.00s!)
  //   5.25..5.85s  600ms pure silence
  //   5.85..6.80s  880Hz next-word tone ("they" starts acoustically at 5.85s, Whisper says 5.00s!)
  const earlyTsSrc = path.join(workDir, "early-whisper.mp4");

  // Source B (continuous no-pause mid-sentence cut -> must fall back to earlier complete sentence):
  //   0.00..2.10s  440Hz tone (Sentence 1: "Finish the idea done.")
  //   2.10..2.50s  400ms pure silence
  //   2.50..5.50s  continuous 440Hz tone with NO silence at all (Sentence 2: "Avoid the illusion here")
  const noPauseSrc = path.join(workDir, "no-pause.mp4");
  const assPath = path.join(workDir, "captions.ass");

  before(async () => {
    await mkdir(workDir, { recursive: true });

    await runFfmpeg({
      args: [
        "-y",
        "-f", "lavfi", "-i", "color=c=navy:size=640x360:rate=30:d=7",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=2.25,volume=-12dB",
        "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono:d=0.50",
        "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=44100:duration=0.75,volume=-12dB",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=1.75,volume=-12dB",
        "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono:d=0.60",
        "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=44100:duration=1.15,volume=-12dB",
        "-filter_complex", "[1:a][2:a][3:a][4:a][5:a][6:a]concat=n=6:v=0:a=1[a]",
        "-map", "0:v", "-map", "[a]",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k",
        earlyTsSrc,
      ],
    });

    await runFfmpeg({
      args: [
        "-y",
        "-f", "lavfi", "-i", "color=c=darkgreen:size=640x360:rate=30:d=6",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=2.10,volume=-12dB",
        "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono:d=0.40",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=3.50,volume=-12dB",
        "-filter_complex", "[1:a][2:a][3:a]concat=n=3:v=0:a=1[a]",
        "-map", "0:v", "-map", "[a]",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k",
        noPauseSrc,
      ],
    });

    await writeFile(
      assPath,
      `[Script Info]
ScriptType: v4.00+
PlayResX: 720
PlayResY: 1280

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,44,&H00FFFFFF,&H0000FFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,2,0,2,20,20,60,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`,
      "utf8",
    );
  });

  after(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it("extends past early Whisper timestamps into real audio silence without including the next word (hard cut & crossfade)", async () => {
    const words: WordToken[] = [
      // Cut 1: Whisper ends "urgency" early at 2.00s and sets nextWord "but" at 2.00s (0ms gap!)
      { w: "Keep", s: 0.2, e: 0.8, granularity: "word" },
      { w: "real", s: 0.9, e: 1.4, granularity: "word" },
      { w: "urgency", s: 1.45, e: 2.0, granularity: "word" },
      { w: "but", s: 2.0, e: 3.3, granularity: "word" },
      // Cut 2: Whisper ends "result" early at 5.00s and sets nextWord "they" at 5.00s (0ms gap!)
      { w: "That", s: 3.6, e: 4.1, granularity: "word" },
      { w: "final", s: 4.15, e: 4.5, granularity: "word" },
      { w: "result", s: 4.55, e: 5.0, granularity: "word" },
      { w: "they", s: 5.0, e: 6.5, granularity: "word" },
    ];

    const rawSegments = [
      { start_sec: 0.1, end_sec: 2.0, start_word_idx: 0, end_word_idx: 2 },
      { start_sec: 3.55, end_sec: 5.0, start_word_idx: 4, end_word_idx: 6 },
    ];

    const srcProbe = await runFfprobe(earlyTsSrc);
    const { segments, speechEndSecs, diagnostics } = await resolveAudioAwareSegments({
      sourcePath: earlyTsSrc,
      hasAudio: true,
      words,
      rawSegments,
      sourceDurationSec: srcProbe.durationSec,
    });

    assert.equal(diagnostics[0]!.strategy, "audio_silence");
    assert.equal(diagnostics[1]!.strategy, "audio_silence");

    // Cut 1 must include the real tail through 2.25s and stop strictly before 2.75s (next word)
    assert.ok(segments[0]!.end_sec >= 2.27, `Cut 1 end too early: ${segments[0]!.end_sec}`);
    assert.ok(segments[0]!.end_sec <= 2.72, `Cut 1 leaked into next word: ${segments[0]!.end_sec}`);
    assert.equal(segments[0]!.end_word_idx, 2);

    // Cut 2 must include the real tail through 5.25s and stop strictly before 5.85s (next word)
    assert.ok(segments[1]!.end_sec >= 5.27, `Cut 2 end too early: ${segments[1]!.end_sec}`);
    assert.ok(segments[1]!.end_sec <= 5.82, `Cut 2 leaked into next word: ${segments[1]!.end_sec}`);
    assert.equal(segments[1]!.end_word_idx, 6);

    const expectedTotal = getSegmentsTotalDuration(segments);

    // Render BOTH hard-cut and audio_crossfade exports with loudnorm + aresample=48000
    for (const mode of ["hard_cut", "audio_crossfade"] as const) {
      const outPath = path.join(workDir, `export-${mode}.mp4`);
      const ass = generateAssCaptions({
        words,
        clipStartSec: segments[0]!.start_sec,
        clipEndSec: segments[1]!.end_sec,
        segments,
        playResX: 720,
        playResY: 1280,
      });
      const srt = generateSrtCaptions({
        words,
        clipStartSec: segments[0]!.start_sec,
        clipEndSec: segments[1]!.end_sec,
        segments,
      });
      // Captions must NOT include "but" or "they" even though end_sec extended into the absorbed pause
      assert.ok(ass.includes("urgency") && ass.includes("result"));
      assert.ok(!/\bbut\b/i.test(ass), "ASS leaked next word 'but'");
      assert.ok(!/\bthey\b/i.test(ass), "ASS leaked next word 'they'");
      assert.ok(!/\bbut\b/i.test(srt), "SRT leaked next word 'but'");
      assert.ok(!/\bthey\b/i.test(srt), "SRT leaked next word 'they'");

      await writeFile(assPath, ass, "utf8");
      const args = buildRenderFfmpegArgs({
        sourcePath: earlyTsSrc,
        outputPath: outPath,
        assPath,
        segments,
        words,
        hasAudio: true,
        layoutMode: "crop_9_16",
        aspectRatio: "9:16",
        resolution: "720p",
        outW: 720,
        outH: 1280,
        cropXExpr: buildDynamicCropXExpr([{ t: 0, x: 0.5 }, { t: expectedTotal, x: 0.5 }], 0.5),
        cropYExpr: "(ih-oh)*0.5",
        fadeOutMs: 60,
        transitions: mode === "audio_crossfade" ? [{ cut_index: 0, mode: "audio_crossfade", crossfade_ms: 80 }] : [],
        segmentSpeechEndSecs: speechEndSecs,
      });
      await runFfmpeg({ args, timeoutMs: 30_000 });

      const outProbe = await runFfprobe(outPath);
      assert.ok(
        Math.abs(outProbe.durationSec - expectedTotal) <= 0.15,
        `${mode}: expected duration ~${expectedTotal.toFixed(3)}s, got ${outProbe.durationSec}s`,
      );

      // Verify full speech tail is audible at Cut 1 end (2.00..2.12s inside output) and trailing silence is quiet
      const cut1Dur = segments[0]!.end_sec - segments[0]!.start_sec;
      const cut1LateSpeechDb = measureRmsDb(outPath, 2.0, 2.12);
      const cut1TailSilenceDb = measureRmsDb(outPath, cut1Dur - 0.08, cut1Dur - 0.01);
      assert.ok(cut1LateSpeechDb > -25, `${mode}: Cut 1 late speech missing (${cut1LateSpeechDb} dB)`);
      assert.ok(cut1TailSilenceDb < -40, `${mode}: Cut 1 tail leaked audio (${cut1TailSilenceDb} dB)`);

      // Verify final second of exported file (Cut 2) preserves full speech tail through ~5.25s source
      const cut2SpeechEndInOut = cut1Dur + (5.2 - segments[1]!.start_sec);
      const cut2LateSpeechDb = measureRmsDb(outPath, cut2SpeechEndInOut - 0.1, cut2SpeechEndInOut);
      assert.ok(cut2LateSpeechDb > -25, `${mode}: Cut 2 late speech missing (${cut2LateSpeechDb} dB)`);
    }
  });

  it("snaps back to an earlier complete sentence when there is no pause at a mid-sentence cut", async () => {
    const words: WordToken[] = [
      { w: "Finish", s: 0.2, e: 0.7, granularity: "word" },
      { w: "the", s: 0.75, e: 1.0, granularity: "word" },
      { w: "idea", s: 1.05, e: 1.5, granularity: "word" },
      { w: "done.", s: 1.55, e: 2.05, granularity: "word" },
      // 400ms silence between 2.10 and 2.50, then continuous speech with NO pause!
      { w: "Avoid", s: 2.55, e: 3.1, granularity: "word" },
      { w: "the", s: 3.12, e: 3.8, granularity: "word" },
      { w: "illusion", s: 3.8, e: 4.5, granularity: "word" },
      { w: "here.", s: 4.55, e: 5.2, granularity: "word" },
    ];

    const srcProbe = await runFfprobe(noPauseSrc);
    const { segments, diagnostics } = await resolveAudioAwareSegments({
      sourcePath: noPauseSrc,
      hasAudio: true,
      words,
      rawSegments: [{ start_sec: 0.1, end_sec: 3.8, start_word_idx: 0, end_word_idx: 5 }],
      sourceDurationSec: srcProbe.durationSec,
    });

    assert.equal(diagnostics[0]!.strategy, "earlier_sentence");
    assert.equal(segments[0]!.end_word_idx, 3, "Must snap back to 'done.'");
    assert.ok(segments[0]!.end_sec >= 2.12 && segments[0]!.end_sec <= 2.47);

    const srt = generateSrtCaptions({
      words,
      clipStartSec: segments[0]!.start_sec,
      clipEndSec: segments[0]!.end_sec,
      segments,
    });
    assert.ok(srt.includes("done."));
    assert.ok(!srt.includes("Avoid"));
    assert.ok(!srt.includes("illusion"));
  });

  it("pulls late Whisper word starts back to the quietest point ~0.10s before acoustic onset with short outside-word fade-in", async () => {
    // Reproduces the "consistency" -> "sistency" bug:
    //   0.00..1.20s  440Hz tone ("do.")
    //   1.20..2.00s  800ms silence
    //   2.00..3.60s  660Hz tone ("Consistency is what...") — actual acoustic start is 2.00s,
    //                but Whisper reports "Consistency" starting late at 2.35s (+350ms late!)
    const lateStartSrc = path.join(workDir, "late-whisper-start.mp4");
    await runFfmpeg({
      args: [
        "-y",
        "-f", "lavfi", "-i", "color=c=black:size=320x240:rate=30:d=4",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=1.20,volume=-12dB",
        "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono:d=0.80",
        "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=44100:duration=1.60,volume=-12dB",
        "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono:d=0.40",
        "-filter_complex", "[1:a][2:a][3:a][4:a]concat=n=4:v=0:a=1[a]",
        "-map", "0:v", "-map", "[a]",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k",
        lateStartSrc,
      ],
    });

    const words: WordToken[] = [
      { w: "do.", s: 0.2, e: 1.2, granularity: "word" },
      // Whisper reports start 350ms late (2.35s instead of 2.00s)
      { w: "Consistency", s: 2.35, e: 2.85, granularity: "word" },
      { w: "works.", s: 2.9, e: 3.55, granularity: "word" },
    ];

    const rawSegments = [
      { start_sec: 2.23, end_sec: 3.65, start_word_idx: 1, end_word_idx: 2 },
    ];

    const probe = await runFfprobe(lateStartSrc);
    const { segments, speechStartSecs, diagnostics } = await resolveAudioAwareSegments({
      sourcePath: lateStartSrc,
      hasAudio: true,
      words,
      rawSegments,
      sourceDurationSec: probe.durationSec,
    });

    assert.equal(diagnostics[0]!.startStrategy, "audio_onset_silence");
    // Must pull start before acoustic onset 2.00s (~0.06..0.15s lead-in) and strictly after prevWord 1.20s
    assert.ok(segments[0]!.start_sec >= 1.84 && segments[0]!.start_sec <= 1.97,
      `Expected ~0.10s lead-in before 2.00s onset, got ${segments[0]!.start_sec}`);
    assert.ok(speechStartSecs[0] !== null && Math.abs(speechStartSecs[0]! - 2.0) < 0.08,
      `Expected detected acoustic onset near 2.00s, got ${speechStartSecs[0]}`);

    const fadeIn = computeSafeSegmentFadeIn(words, segments[0]!, {
      desiredFadeInSec: 0.01,
      actualSpeechStartSec: speechStartSecs[0],
    });
    assert.equal(fadeIn.applyFade, true);
    assert.ok(fadeIn.fadeInDurSec <= 0.012);
    // Fade-in must finish strictly BEFORE the acoustic onset of "Consistency"
    assert.ok(segments[0]!.start_sec + fadeIn.fadeInDurSec < speechStartSecs[0]!);
  });

  it("never overrides manually set start or end timestamps", async () => {
    const words: WordToken[] = [
      { w: "Keep", s: 0.2, e: 0.8, granularity: "word" },
      { w: "real", s: 0.9, e: 1.4, granularity: "word" },
      { w: "urgency", s: 1.45, e: 2.0, granularity: "word" },
      { w: "but", s: 2.0, e: 3.3, granularity: "word" },
    ];
    const manualSeg = {
      start_sec: 0.42,
      end_sec: 1.88,
      start_word_idx: 0,
      end_word_idx: 2,
      manual_start: true,
      manual_end: true,
    };

    const probe = await runFfprobe(earlyTsSrc);
    const { segments, diagnostics } = await resolveAudioAwareSegments({
      sourcePath: earlyTsSrc,
      hasAudio: true,
      words,
      rawSegments: [manualSeg],
      sourceDurationSec: probe.durationSec,
    });

    assert.equal(diagnostics[0]!.startStrategy, "manual");
    assert.equal(diagnostics[0]!.strategy, "manual");
    assert.equal(segments[0]!.start_sec, 0.42);
    assert.equal(segments[0]!.end_sec, 1.88);
    assert.equal(resolveAudibleSegmentEndSec(words, manualSeg), 1.88);
  });
});

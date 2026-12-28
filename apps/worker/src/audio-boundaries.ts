import { spawn } from "node:child_process";
import {
  type ClipSegment,
  findOverlappingWordBoundaries,
  findWordSpanForRange,
  mergeAndNormalizeSegments,
  resolveAudibleSegmentEndSec,
  resolveWordTimestampOverlaps,
  type WordOverlapBoundary,
  type WordToken,
} from "@clipstack/shared";

export interface SilenceInterval {
  startSec: number;
  endSec: number | null;
}

export type AudioBoundaryStrategy =
  | "audio_silence"
  | "earlier_sentence"
  | "word_fallback";

export interface SegmentAudioBoundaryDiagnostic {
  cutIndex: number;
  savedStartSec: number;
  savedEndSec: number;
  finalRenderEndSec: number;
  lastWord: string | null;
  lastWordEndSec: number | null;
  nextWord: string | null;
  nextWordStartSec: number | null;
  audioSpeechEndSec: number | null;
  strategy: AudioBoundaryStrategy;
}

const ABBREVIATIONS = new Set([
  "mr.",
  "mrs.",
  "ms.",
  "dr.",
  "prof.",
  "sr.",
  "jr.",
  "st.",
  "vs.",
  "etc.",
  "e.g.",
  "i.e.",
  "u.s.",
  "u.k.",
]);

function isSentenceEndingWord(word: string): boolean {
  const trimmed = word.trim();
  if (!/[.!?]["')\]]*$/.test(trimmed)) return false;
  const cleaned = trimmed.replace(/["')\]]+$/g, "").toLowerCase();
  return !ABBREVIATIONS.has(cleaned);
}

function runSilenceDetectOnce(
  mediaPath: string,
  windowStartSec: number,
  windowDurSec: number,
  noiseDb: number,
  minSilenceSec: number,
  timeoutMs = 15_000,
): Promise<SilenceInterval[]> {
  const safeStart = Math.max(0, windowStartSec);
  const safeDur = Math.max(0.1, windowDurSec);

  return new Promise((resolve) => {
    const child = spawn(
      "ffmpeg",
      [
        "-hide_banner",
        "-nostats",
        "-ss",
        safeStart.toFixed(3),
        "-t",
        safeDur.toFixed(3),
        "-i",
        mediaPath,
        "-vn",
        "-af",
        `silencedetect=noise=${noiseDb}dB:d=${minSilenceSec.toFixed(3)}`,
        "-f",
        "null",
        "-",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

    let stderr = "";
    let settled = false;
    const finish = (intervals: SilenceInterval[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(intervals);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
      finish([]);
    }, timeoutMs);

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 64_000) stderr = stderr.slice(-64_000);
    });

    child.on("error", () => finish([]));
    child.on("close", (code) => {
      if (code !== 0) {
        finish([]);
        return;
      }
      const intervals: SilenceInterval[] = [];
      for (const line of stderr.split(/\r?\n/)) {
        const ms = line.match(/silence_start:\s*(-?[0-9.]+)/);
        const me = line.match(/silence_end:\s*(-?[0-9.]+)/);
        if (ms) {
          const relStart = Number.parseFloat(ms[1]!);
          if (Number.isFinite(relStart)) {
            intervals.push({
              startSec: Number(Math.max(safeStart, safeStart + relStart).toFixed(3)),
              endSec: null,
            });
          }
        }
        if (me && intervals.length > 0) {
          const relEnd = Number.parseFloat(me[1]!);
          if (Number.isFinite(relEnd)) {
            const last = intervals[intervals.length - 1]!;
            if (last.endSec === null) {
              last.endSec = Number(Math.max(last.startSec, safeStart + relEnd).toFixed(3));
            }
          }
        }
      }
      finish(intervals);
    });
  });
}

/**
 * Runs FFmpeg silencedetect on a short window using fast input seeking.
 * If the entire window appears silent at the primary threshold (e.g. quiet mic),
 * retries once at -42dB.
 */
export async function detectSilenceIntervalsInWindow(
  mediaPath: string,
  windowStartSec: number,
  windowDurSec: number,
  opts?: { noiseDb?: number; minSilenceSec?: number; timeoutMs?: number },
): Promise<SilenceInterval[]> {
  const noiseDb = opts?.noiseDb ?? -32;
  const minSilenceSec = opts?.minSilenceSec ?? 0.06;
  const timeoutMs = opts?.timeoutMs ?? 15_000;

  const intervals = await runSilenceDetectOnce(
    mediaPath,
    windowStartSec,
    windowDurSec,
    noiseDb,
    minSilenceSec,
    timeoutMs,
  );

  const wholeWindowSilent =
    intervals.length === 1 &&
    intervals[0]!.startSec <= Math.max(0, windowStartSec) + 0.02 &&
    intervals[0]!.endSec === null;

  if (wholeWindowSilent && noiseDb > -42) {
    return runSilenceDetectOnce(
      mediaPath,
      windowStartSec,
      windowDurSec,
      -42,
      minSilenceSec,
      timeoutMs,
    );
  }

  return intervals;
}

function findFirstPauseAfterWord(
  intervals: SilenceInterval[],
  params: {
    segStartSec: number;
    wordEndSec: number;
    nextWord: WordToken | null;
    maxSearchEnd: number;
    minSilenceSec: number;
  },
): SilenceInterval | null {
  const { segStartSec, wordEndSec, nextWord, maxSearchEnd, minSilenceSec } = params;
  const lowerBound = Math.max(segStartSec + 0.1, wordEndSec - 0.08);
  const hasRealWhisperGap = Boolean(nextWord && nextWord.s - wordEndSec >= 0.08);
  const upperBound = nextWord
    ? hasRealWhisperGap
      ? nextWord.s - 0.02
      : Math.min(nextWord.e - 0.04, wordEndSec + 0.9)
    : maxSearchEnd;

  for (const iv of intervals) {
    if (iv.startSec < lowerBound || iv.startSec > upperBound) continue;
    const ivEnd = iv.endSec ?? maxSearchEnd;
    if (ivEnd - iv.startSec >= minSilenceSec) {
      return iv;
    }
  }
  return null;
}

function computeEndInsideSilence(params: {
  iv: SilenceInterval;
  segStartSec: number;
  wordEndSec: number;
  nextWord: WordToken | null;
  maxSearchEnd: number;
  isLastSegment: boolean;
  sourceDurationSec: number | null;
}): { endSec: number; speechEndSec: number } | null {
  const {
    iv,
    segStartSec,
    wordEndSec,
    nextWord,
    maxSearchEnd,
    isLastSegment,
    sourceDurationSec,
  } = params;
  const speechStopSec = iv.startSec;
  const nextSpeechOnsetSec = iv.endSec ?? maxSearchEnd;
  const desiredTail = isLastSegment ? 0.18 : 0.12;
  const hasRealWhisperGap = Boolean(nextWord && nextWord.s - wordEndSec >= 0.08);

  let safeCeiling = maxSearchEnd;
  if (nextWord) {
    safeCeiling = hasRealWhisperGap
      ? Math.min(nextSpeechOnsetSec - 0.03, nextWord.s - 0.02)
      : nextSpeechOnsetSec - 0.03;
  }
  if (
    typeof sourceDurationSec === "number" &&
    Number.isFinite(sourceDurationSec) &&
    sourceDurationSec > 0
  ) {
    safeCeiling = Math.min(safeCeiling, sourceDurationSec);
  }

  let resolvedEnd = Math.min(speechStopSec + desiredTail, safeCeiling);
  resolvedEnd = Math.max(resolvedEnd, Math.min(safeCeiling, speechStopSec + 0.02));
  if (!Number.isFinite(resolvedEnd) || resolvedEnd <= segStartSec + 0.2) {
    return null;
  }

  return {
    endSec: Number(resolvedEnd.toFixed(3)),
    speechEndSec: Number(Math.max(wordEndSec, speechStopSec).toFixed(3)),
  };
}

/**
 * Resolves each segment's render end against actual source audio using FFmpeg
 * silencedetect so early Whisper word timestamps (or zero-gap absorbed pauses)
 * never cut off the final word. When speech runs continuously past a cut with
 * no pause, snaps back to the last earlier complete sentence that has a real
 * pause. Always pins `end_word_idx` so captions and fade-outs never leak `nextWord`.
 */
export async function resolveAudioAwareSegments(params: {
  sourcePath: string;
  hasAudio: boolean;
  words: WordToken[];
  rawSegments: ClipSegment[];
  sourceDurationSec: number | null;
  noiseDb?: number;
  minSilenceSec?: number;
}): Promise<{
  segments: ClipSegment[];
  speechEndSecs: Array<number | null>;
  diagnostics: SegmentAudioBoundaryDiagnostic[];
}> {
  const {
    sourcePath,
    hasAudio,
    words,
    rawSegments,
    sourceDurationSec,
    noiseDb = -32,
    minSilenceSec = 0.06,
  } = params;

  const segments: ClipSegment[] = [];
  const speechEndSecs: Array<number | null> = [];
  const diagnostics: SegmentAudioBoundaryDiagnostic[] = [];

  for (let idx = 0; idx < rawSegments.length; idx++) {
    const seg = rawSegments[idx]!;
    const isLast = idx === rawSegments.length - 1;
    const fallbackEnd = resolveAudibleSegmentEndSec(words, seg, {
      isLastSegment: isLast,
      sourceDurationSec,
    });

    const span = findWordSpanForRange(words, seg.start_sec, seg.end_sec);
    const startIdx =
      typeof seg.start_word_idx === "number" &&
      seg.start_word_idx >= 0 &&
      seg.start_word_idx < words.length
        ? seg.start_word_idx
        : span.startIdx;
    const endIdx =
      typeof seg.end_word_idx === "number" &&
      seg.end_word_idx >= 0 &&
      seg.end_word_idx < words.length
        ? seg.end_word_idx
        : span.endIdx;

    const lastWord = endIdx >= 0 ? words[endIdx]! : null;
    const nextWord =
      endIdx >= 0 && endIdx + 1 < words.length ? words[endIdx + 1]! : null;

    if (!hasAudio || !lastWord || words.length === 0) {
      segments.push({ ...seg, end_sec: fallbackEnd });
      speechEndSecs.push(null);
      diagnostics.push({
        cutIndex: idx,
        savedStartSec: seg.start_sec,
        savedEndSec: seg.end_sec,
        finalRenderEndSec: fallbackEnd,
        lastWord: lastWord?.w ?? null,
        lastWordEndSec: lastWord?.e ?? null,
        nextWord: nextWord?.w ?? null,
        nextWordStartSec: nextWord?.s ?? null,
        audioSpeechEndSec: null,
        strategy: "word_fallback",
      });
      continue;
    }

    const pinnedBase: ClipSegment = {
      ...seg,
      ...(startIdx >= 0 ? { start_word_idx: startIdx } : {}),
      end_word_idx: endIdx,
    };

    // Snap start_sec safely out of any preceding word so neighbors never bleed in
    // (strictly >= prevWord.e, never crossing back across a resolved word boundary).
    // NEVER override a start timestamp that the user set manually.
    if (seg.manual_start !== true) {
      const firstWord = startIdx >= 0 ? words[startIdx]! : null;
      const prevWord = startIdx > 0 ? words[startIdx - 1]! : null;
      if (firstWord && prevWord) {
        const minSafeStart = Math.min(firstWord.s, Math.max(0, prevWord.e));
        if (pinnedBase.start_sec < minSafeStart) {
          pinnedBase.start_sec = Number(
            Math.max(
              minSafeStart,
              Math.min(firstWord.s, (prevWord.e + firstWord.s) * 0.5),
            ).toFixed(3),
          );
        }
      }
    }

    const hasRealGap = Boolean(nextWord && nextWord.s - lastWord.e >= 0.08);
    const maxEndCap = sourceDurationSec && sourceDurationSec > 0 ? sourceDurationSec : lastWord.e + 1.5;
    const maxSearchEnd = Math.min(
      maxEndCap,
      !nextWord
        ? lastWord.e + 1.2
        : hasRealGap
          ? nextWord.s + 0.15
          : Math.min(Math.max(nextWord.e + 0.1, lastWord.e + 0.6), lastWord.e + 1.5),
    );
    const winStart = Math.max(seg.start_sec, lastWord.e - 0.15);
    const intervals = await detectSilenceIntervalsInWindow(
      sourcePath,
      winStart,
      Math.max(0.25, maxSearchEnd - winStart),
      { noiseDb, minSilenceSec },
    );

    const primaryPause = findFirstPauseAfterWord(intervals, {
      segStartSec: seg.start_sec,
      wordEndSec: lastWord.e,
      nextWord,
      maxSearchEnd,
      minSilenceSec,
    });

    if (primaryPause) {
      const resolved = computeEndInsideSilence({
        iv: primaryPause,
        segStartSec: seg.start_sec,
        wordEndSec: lastWord.e,
        nextWord,
        maxSearchEnd,
        isLastSegment: isLast,
        sourceDurationSec,
      });
      if (resolved) {
        segments.push({ ...pinnedBase, end_sec: resolved.endSec });
        speechEndSecs.push(resolved.speechEndSec);
        diagnostics.push({
          cutIndex: idx,
          savedStartSec: seg.start_sec,
          savedEndSec: seg.end_sec,
          finalRenderEndSec: resolved.endSec,
          lastWord: lastWord.w,
          lastWordEndSec: lastWord.e,
          nextWord: nextWord?.w ?? null,
          nextWordStartSec: nextWord?.s ?? null,
          audioSpeechEndSec: resolved.speechEndSec,
          strategy: "audio_silence",
        });
        continue;
      }
    }

    // No pause after `lastWord` and speech continues into `nextWord`:
    // walk backward to find an earlier complete sentence with a real pause.
    let snappedEarlier = false;
    if (nextWord) {
      const floorIdx = Math.max(0, startIdx) + 2;
      for (let k = endIdx - 1; k >= floorIdx; k--) {
        const candWord = words[k]!;
        if (!isSentenceEndingWord(candWord.w)) continue;
        if (candWord.e - seg.start_sec < 1.2) break;

        const candNext = words[k + 1] ?? null;
        const candHasRealGap = Boolean(candNext && candNext.s - candWord.e >= 0.08);
        const candMaxSearchEnd = Math.min(
          maxEndCap,
          !candNext
            ? candWord.e + 1.0
            : candHasRealGap
              ? candNext.s + 0.15
              : Math.min(Math.max(candNext.e + 0.1, candWord.e + 0.6), candWord.e + 1.2),
        );
        const candWinStart = Math.max(seg.start_sec, candWord.e - 0.15);
        const candIntervals = await detectSilenceIntervalsInWindow(
          sourcePath,
          candWinStart,
          Math.max(0.25, candMaxSearchEnd - candWinStart),
          { noiseDb, minSilenceSec },
        );
        const candPause = findFirstPauseAfterWord(candIntervals, {
          segStartSec: seg.start_sec,
          wordEndSec: candWord.e,
          nextWord: candNext,
          maxSearchEnd: candMaxSearchEnd,
          minSilenceSec,
        });

        if (candPause) {
          const resolved = computeEndInsideSilence({
            iv: candPause,
            segStartSec: seg.start_sec,
            wordEndSec: candWord.e,
            nextWord: candNext,
            maxSearchEnd: candMaxSearchEnd,
            isLastSegment: isLast,
            sourceDurationSec,
          });
          if (resolved) {
            segments.push({
              ...pinnedBase,
              end_sec: resolved.endSec,
              end_word_idx: k,
            });
            speechEndSecs.push(resolved.speechEndSec);
            diagnostics.push({
              cutIndex: idx,
              savedStartSec: seg.start_sec,
              savedEndSec: seg.end_sec,
              finalRenderEndSec: resolved.endSec,
              lastWord: candWord.w,
              lastWordEndSec: candWord.e,
              nextWord: candNext?.w ?? null,
              nextWordStartSec: candNext?.s ?? null,
              audioSpeechEndSec: resolved.speechEndSec,
              strategy: "earlier_sentence",
            });
            snappedEarlier = true;
            break;
          }
        }
      }
    }

    if (!snappedEarlier) {
      segments.push({ ...pinnedBase, end_sec: fallbackEnd });
      speechEndSecs.push(null);
      diagnostics.push({
        cutIndex: idx,
        savedStartSec: seg.start_sec,
        savedEndSec: seg.end_sec,
        finalRenderEndSec: fallbackEnd,
        lastWord: lastWord.w,
        lastWordEndSec: lastWord.e,
        nextWord: nextWord?.w ?? null,
        nextWordStartSec: nextWord?.s ?? null,
        audioSpeechEndSec: null,
        strategy: "word_fallback",
      });
    }
  }

  // Prevent any overlapping or touching adjacent segments from doubling words
  // or audio frames in FFmpeg concat.
  const mergedSegments = mergeAndNormalizeSegments(words, segments, {
    mergeGapSec: 0.02,
    sourceDurationSec,
    preserveOrder: true,
  });
  const finalSpeechEndSecs =
    mergedSegments.length === segments.length
      ? speechEndSecs
      : mergedSegments.map(() => null);

  return {
    segments: mergedSegments,
    speechEndSecs: finalSpeechEndSecs,
    diagnostics,
  };
}

const PCM_SAMPLE_RATE = 8000;
const PCM_FRAME_SAMPLES = 80; // 10ms frames at 8 kHz

function computeQuietestFrameTimeFromPcm(
  pcm: Buffer,
  pcmStartSec: number,
  searchStartSec: number,
  searchEndSec: number,
): number | null {
  const totalSamples = Math.floor(pcm.length / 2);
  if (totalSamples < PCM_FRAME_SAMPLES) return null;

  const startSample = Math.max(
    0,
    Math.floor((searchStartSec - pcmStartSec) * PCM_SAMPLE_RATE),
  );
  const endSample = Math.min(
    totalSamples,
    Math.ceil((searchEndSec - pcmStartSec) * PCM_SAMPLE_RATE),
  );
  if (endSample - startSample < PCM_FRAME_SAMPLES) return null;

  let bestRms = Number.POSITIVE_INFINITY;
  let bestSampleCenter = -1;
  const hop = Math.floor(PCM_FRAME_SAMPLES / 2); // 5ms hop

  for (let pos = startSample; pos + PCM_FRAME_SAMPLES <= endSample; pos += hop) {
    let sumSq = 0;
    for (let j = 0; j < PCM_FRAME_SAMPLES; j += 1) {
      const sample = pcm.readInt16LE((pos + j) * 2);
      sumSq += sample * sample;
    }
    const rms = sumSq / PCM_FRAME_SAMPLES;
    if (rms < bestRms) {
      bestRms = rms;
      bestSampleCenter = pos + PCM_FRAME_SAMPLES / 2;
    }
  }

  if (bestSampleCenter < 0) return null;
  return Number((pcmStartSec + bestSampleCenter / PCM_SAMPLE_RATE).toFixed(3));
}

/**
 * Finds the quietest 10ms RMS frame inside `[windowStartSec, windowEndSec]`
 * using FFmpeg 8 kHz mono PCM. Returns `null` if audio cannot be inspected.
 */
export function findQuietestPointInAudio(
  mediaPath: string,
  windowStartSec: number,
  windowEndSec: number,
  timeoutMs = 10_000,
): Promise<number | null> {
  const safeStart = Math.max(0, windowStartSec);
  const safeEnd = Math.max(safeStart + 0.02, windowEndSec);
  const dur = safeEnd - safeStart;

  return new Promise((resolve) => {
    const child = spawn(
      "ffmpeg",
      [
        "-hide_banner",
        "-nostats",
        "-ss",
        safeStart.toFixed(3),
        "-t",
        dur.toFixed(3),
        "-i",
        mediaPath,
        "-vn",
        "-ac",
        "1",
        "-ar",
        String(PCM_SAMPLE_RATE),
        "-f",
        "s16le",
        "-",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );

    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (value: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
      finish(null);
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code !== 0 || chunks.length === 0) {
        finish(null);
        return;
      }
      const pcm = Buffer.concat(chunks);
      finish(computeQuietestFrameTimeFromPcm(pcm, safeStart, safeStart, safeEnd));
    });
  });
}

/**
 * Computes per-10ms RMS energies for an entire audio track in ONE streaming
 * FFmpeg pass (low memory: ~1 KB per second of audio -> ~2.4 MB for 40 min).
 */
function scanAudioRmsFrames(
  mediaPath: string,
  timeoutMs = 60_000,
): Promise<number[] | null> {
  return new Promise((resolve) => {
    const child = spawn(
      "ffmpeg",
      [
        "-hide_banner",
        "-nostats",
        "-i",
        mediaPath,
        "-vn",
        "-ac",
        "1",
        "-ar",
        String(PCM_SAMPLE_RATE),
        "-f",
        "s16le",
        "-",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );

    const rmsFrames: number[] = [];
    let carry: Buffer = Buffer.alloc(0);
    const frameBytes = PCM_FRAME_SAMPLES * 2;
    let settled = false;

    const finish = (value: number[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
      finish(null);
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      const combined = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
      let offset = 0;
      while (offset + frameBytes <= combined.length) {
        let sumSq = 0;
        for (let j = 0; j < PCM_FRAME_SAMPLES; j += 1) {
          const sample = combined.readInt16LE(offset + j * 2);
          sumSq += sample * sample;
        }
        rmsFrames.push(sumSq / PCM_FRAME_SAMPLES);
        offset += frameBytes;
      }
      carry = combined.subarray(offset);
    });

    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code !== 0 || rmsFrames.length === 0) {
        finish(null);
        return;
      }
      finish(rmsFrames);
    });
  });
}

function findQuietestInRmsFrames(
  rmsFrames: number[],
  startSec: number,
  endSec: number,
): number | null {
  const startIdx = Math.max(0, Math.floor(startSec * 100));
  const endIdx = Math.min(rmsFrames.length - 1, Math.ceil(endSec * 100));
  if (endIdx < startIdx) return null;

  let best = Number.POSITIVE_INFINITY;
  let bestIdx = -1;
  for (let i = startIdx; i <= endIdx; i += 1) {
    const val = rmsFrames[i]!;
    if (val < best) {
      best = val;
      bestIdx = i;
    }
  }
  if (bestIdx < 0) return null;
  return Number(((bestIdx + 0.5) / 100).toFixed(3));
}

/**
 * Resolves overlapping adjacent word timestamps using the quietest point in
 * the audio near each overlap. Falls back seamlessly to the midpoint when no
 * audio path is available or inspection fails.
 */
export async function resolveWordTimestampOverlapsWithAudio(
  words: WordToken[],
  mediaPath: string | null | undefined,
  options?: {
    hasAudio?: boolean;
    minWordDurSec?: number;
    /** Optional filter so clip exports only inspect overlaps touching clip ranges. */
    onlyIndices?: ReadonlySet<number>;
  },
): Promise<{ words: WordToken[]; overlapCount: number; resolvedCount: number; audioResolvedCount: number }> {
  const minDur = options?.minWordDurSec ?? 0.02;
  const overlaps = findOverlappingWordBoundaries(words, minDur);
  if (overlaps.length === 0) {
    const res = resolveWordTimestampOverlaps(words, { minWordDurSec: minDur });
    return { ...res, audioResolvedCount: 0 };
  }

  const targetOverlaps: WordOverlapBoundary[] = options?.onlyIndices
    ? overlaps.filter((o) => options.onlyIndices!.has(o.index))
    : overlaps;

  const overrides = new Map<number, number>();
  let audioResolvedCount = 0;

  if (mediaPath && (options?.hasAudio ?? true) && targetOverlaps.length > 0) {
    if (targetOverlaps.length <= 6) {
      for (const ov of targetOverlaps) {
        if (ov.maxBoundarySec <= ov.minBoundarySec) continue;
        const quiet = await findQuietestPointInAudio(
          mediaPath,
          ov.minBoundarySec,
          ov.maxBoundarySec,
        );
        if (quiet !== null) {
          overrides.set(ov.index, quiet);
          audioResolvedCount += 1;
        }
      }
    } else {
      const rmsFrames = await scanAudioRmsFrames(mediaPath);
      if (rmsFrames) {
        for (const ov of targetOverlaps) {
          if (ov.maxBoundarySec <= ov.minBoundarySec) continue;
          const quiet = findQuietestInRmsFrames(
            rmsFrames,
            ov.minBoundarySec,
            ov.maxBoundarySec,
          );
          if (quiet !== null) {
            overrides.set(ov.index, quiet);
            audioResolvedCount += 1;
          }
        }
      }
    }
  }

  const res = resolveWordTimestampOverlaps(words, {
    boundaryOverrides: overrides,
    minWordDurSec: minDur,
  });
  return { ...res, audioResolvedCount };
}

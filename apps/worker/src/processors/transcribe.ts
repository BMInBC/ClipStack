import { createReadStream } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Groq from "groq-sdk";
import {
  type TranscribeJobPayload,
  type TranscriptTimingGranularity,
  type WordToken,
} from "@clipstack/shared";
import { COLLECTIONS, nowIso } from "@clipstack/shared/firestore";
import {
  downloadObjectToFile,
  putJsonToS3,
  transcriptBlobKey,
} from "@clipstack/shared/storage";
import {
  checkProjectCreditBalanceBeforeAnalysis,
  requirePositiveDurationSec,
} from "../credits.js";
import { db } from "../db.js";
import { runFfmpeg, runFfprobe } from "../ffmpeg.js";
import {
  createProgressReporter,
  isActivePipelineRun,
  markProjectFailed,
  reportStageProgress,
} from "../progress.js";
import { addMediaFastJobSafe } from "../redis.js";
import { clearStageStart, recordStageStart, recordStageTiming } from "../stage-timings.js";

const MAX_WHISPER_FILE_BYTES = 24 * 1024 * 1024; // 24 MiB safety margin under Groq's 25 MB limit
const AUDIO_CHUNK_SECONDS = 600; // 10-minute chunks keep long recordings reliable and fast
const CHUNK_THRESHOLD_SECONDS = 900; // anything longer than 15 min is always split

function buildMockTranscript(durationSec: number): {
  language: string;
  fullText: string;
  words: WordToken[];
} {
  const sampleSentences = [
    "Most solo creators spend six hours editing one long video and still walk away with only a single post.",
    "Instead, treat your raw recording as a source asset and trim directly from the word-level transcript.",
    "When you cut on exact spoken words, you remove filler pauses in seconds without wrestling a timeline.",
    "Next, reframe to nine by sixteen with safe-zone karaoke captions so mobile viewers stay locked in.",
    "Finally, turn the same core insight into an X thread, a LinkedIn post, and a crisp newsletter blurb.",
    "That is how one twenty-minute recording fuels an entire week of consistent publishing.",
  ];

  const allWords = sampleSentences.join(" ").split(/\s+/);
  const safeDuration = Math.max(30, durationSec || 90);
  const step = Math.min(0.45, (safeDuration - 2) / Math.max(1, allWords.length));

  const words: WordToken[] = allWords.map((w, idx) => {
    const s = Number((1 + idx * step).toFixed(3));
    const e = Number((s + step * 0.85).toFixed(3));
    return {
      w,
      s,
      e,
      startMs: Math.round(s * 1000),
      endMs: Math.round(e * 1000),
      granularity: "word",
    };
  });

  return {
    language: "en",
    fullText: sampleSentences.join(" "),
    words,
  };
}

interface GroqVerboseTranscription {
  language?: string;
  text?: string;
  words?: Array<{ word?: string; start?: number; end?: number }>;
  segments?: Array<{ text?: string; start?: number; end?: number }>;
}

function isTransientWhisperError(err: unknown): boolean {
  const status =
    err && typeof err === "object" && "status" in err
      ? Number((err as { status?: unknown }).status)
      : NaN;
  if (status === 429 || (status >= 500 && status <= 599)) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /429|rate.?limit|timeout|timed.?out|econnreset|etimedout|socket|network|connection|5\d\d|fetch failed/i.test(
    msg,
  );
}

async function transcribeFileWithRetry(
  groq: Groq,
  filePath: string,
  model: string,
  maxRetries = 4,
): Promise<GroqVerboseTranscription> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    try {
      return (await groq.audio.transcriptions.create({
        file: createReadStream(filePath),
        model,
        response_format: "verbose_json",
        timestamp_granularities: ["word", "segment"],
      })) as unknown as GroqVerboseTranscription;
    } catch (err) {
      lastErr = err;
      if (attempt >= maxRetries || !isTransientWhisperError(err)) {
        throw err;
      }
      const delayMs = 1500 * 2 ** (attempt - 1);
      console.warn(
        `[worker:transcribe] Transient Whisper error (attempt ${attempt}/${maxRetries}), retrying in ${delayMs}ms:`,
        err instanceof Error ? err.message : String(err),
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr;
}

function extractTokensFromResponse(
  response: GroqVerboseTranscription,
  offsetSec = 0,
): { words: WordToken[]; granularity: TranscriptTimingGranularity } {
  if (Array.isArray(response.words) && response.words.length > 0) {
    const words = response.words
      .filter(
        (token) =>
          typeof token.word === "string" &&
          token.word.trim().length > 0 &&
          typeof token.start === "number" &&
          typeof token.end === "number" &&
          Number.isFinite(token.start) &&
          Number.isFinite(token.end),
      )
      .map((token) => {
        const s = Number(Math.max(0, token.start! + offsetSec).toFixed(3));
        const e = Number(Math.max(s + 0.02, token.end! + offsetSec).toFixed(3));
        return {
          w: token.word!.trim(),
          s,
          e,
          startMs: Math.round(s * 1000),
          endMs: Math.round(e * 1000),
          granularity: "word" as const,
        };
      });
    return { words, granularity: words.length > 0 ? "word" : "none" };
  }

  if (Array.isArray(response.segments) && response.segments.length > 0) {
    const words: WordToken[] = [];
    // Keep honest sentence/segment granularity instead of inventing fake word timestamps
    for (const seg of response.segments) {
      const segText = (seg.text || "").trim();
      if (!segText) continue;
      if (typeof seg.start !== "number" || typeof seg.end !== "number") {
        continue;
      }
      const s = Number(Math.max(0, seg.start + offsetSec).toFixed(3));
      const e = Number(Math.max(s + 0.1, seg.end + offsetSec).toFixed(3));
      words.push({
        w: segText,
        s,
        e,
        startMs: Math.round(s * 1000),
        endMs: Math.round(e * 1000),
        granularity: "segment",
      });
    }
    return { words, granularity: words.length > 0 ? "segment" : "none" };
  }

  return { words: [], granularity: "none" };
}

export async function processTranscribeJob(
  payload: TranscribeJobPayload,
  options?: { isRetry?: boolean; isFinalAttempt?: boolean; queueWaitMs?: number },
): Promise<void> {
  const { projectId, runId } = payload;
  const isFinalAttempt = options?.isFinalAttempt ?? true;
  const stageStartedAtMs = Date.now();
  let knownDurationSec: number | null = null;
  const workDir = path.join(os.tmpdir(), "jobs", `transcribe-${projectId}-${Date.now()}`);
  const progress = createProgressReporter({
    projectId,
    status: "transcribing",
    runId,
    initialPercent: options?.isRetry ? 0 : 10,
    initialLabel: options?.isRetry ? "Retrying..." : "Preparing transcription...",
  });

  try {
    if (!(await isActivePipelineRun(projectId, runId))) {
      console.log(
        `[worker:transcribe] Skipping stale run ${runId} for project ${projectId}`,
      );
      return;
    }
    const projectSnap = await db.collection(COLLECTIONS.projects).doc(projectId).get();
    const project = projectSnap.exists
      ? (projectSnap.data() as {
          audio_r2_key?: string | null;
          duration_sec?: number | string | null;
        })
      : null;
    if (!project || !project.audio_r2_key) {
      throw new Error(`Project audio missing for project ${projectId}`);
    }

    const durationSec = requirePositiveDurationSec(
      project.duration_sec,
      `project ${projectId}`,
    );
    knownDurationSec = durationSec;
    await checkProjectCreditBalanceBeforeAnalysis(projectId, durationSec);
    await recordStageStart(projectId, runId);
    if (options?.isRetry) {
      await progress.emit(0, "Retrying...", { reset: true });
    }
    await progress.emit(15, "Downloading audio track...");
    progress.startHeartbeat();
    let language = "en";
    let fullText = "";
    let words: WordToken[] = [];
    let timingGranularity: TranscriptTimingGranularity = "none";

    if (process.env.DEV_MOCK_AI === "true") {
      const mock = buildMockTranscript(durationSec);
      language = mock.language;
      fullText = mock.fullText;
      words = mock.words;
      timingGranularity = words.length > 0 ? "word" : "none";
    } else {
      const apiKey = process.env.GROQ_API_KEY?.trim();
      if (!apiKey) {
        throw new Error(
          "GROQ_API_KEY is not set. Provide a Groq API key or set DEV_MOCK_AI=true for local mock mode.",
        );
      }

      await mkdir(workDir, { recursive: true });
      const audioPath = path.join(workDir, "audio.mp3");
      await downloadObjectToFile(project.audio_r2_key, audioPath);

      await progress.emit(40, "Transcribing speech with Whisper...");
      const groq = new Groq({
        apiKey,
        timeout: Number(process.env.GROQ_WHISPER_TIMEOUT_MS || "600000"),
        maxRetries: 0,
      });
      const whisperModel =
        process.env.GROQ_WHISPER_MODEL || "whisper-large-v3-turbo";

      const audioSize = (await stat(audioPath)).size;
      if (audioSize <= MAX_WHISPER_FILE_BYTES && durationSec <= CHUNK_THRESHOLD_SECONDS) {
        const response = await transcribeFileWithRetry(
          groq,
          audioPath,
          whisperModel,
        );
        language = response.language || "en";
        fullText = (response.text || "").trim();
        const extracted = extractTokensFromResponse(response, 0);
        words = extracted.words;
        timingGranularity = extracted.granularity;
      } else {
        await progress.emit(
          42,
          "Splitting long audio for fast transcription...",
        );
        const chunkPattern = path.join(workDir, "chunk_%03d.mp3");
        await runFfmpeg({
          args: [
            "-y",
            "-i",
            audioPath,
            "-f",
            "segment",
            "-segment_time",
            String(AUDIO_CHUNK_SECONDS),
            "-c",
            "copy",
            chunkPattern,
          ],
          timeoutMs: 5 * 60 * 1000,
        });

        const chunkNames = (await readdir(workDir))
          .filter((name) => /^chunk_\d+\.mp3$/i.test(name))
          .sort();
        if (chunkNames.length === 0) {
          throw new Error("Failed to split audio into chunks for transcription.");
        }

        const chunkPaths = chunkNames.map((name) => path.join(workDir, name));
        const chunkOffsets: number[] = [];
        let runningOffset = 0;
        for (const chunkPath of chunkPaths) {
          chunkOffsets.push(runningOffset);
          const probe = await runFfprobe(chunkPath);
          runningOffset += Math.max(0, probe.durationSec);
        }

        const chunkResults: Array<{
          language: string;
          text: string;
          words: WordToken[];
          granularity: TranscriptTimingGranularity;
        }> = new Array(chunkPaths.length);

        let nextIdx = 0;
        let completed = 0;
        const concurrency = Math.min(2, chunkPaths.length);
        const runWorker = async () => {
          while (nextIdx < chunkPaths.length) {
            const idx = nextIdx;
            nextIdx += 1;
            const resp = await transcribeFileWithRetry(
              groq,
              chunkPaths[idx]!,
              whisperModel,
            );
            const extracted = extractTokensFromResponse(
              resp,
              chunkOffsets[idx]!,
            );
            chunkResults[idx] = {
              language: resp.language || "en",
              text: (resp.text || "").trim(),
              words: extracted.words,
              granularity: extracted.granularity,
            };
            completed += 1;
            const pct = Math.min(
              86,
              44 + Math.round((completed / chunkPaths.length) * 42),
            );
            await progress.emit(
              pct,
              `Transcribing audio (${completed}/${chunkPaths.length})...`,
            );
          }
        };

        await Promise.all(Array.from({ length: concurrency }, () => runWorker()));

        language = chunkResults.find((r) => r?.language)?.language || "en";
        fullText = chunkResults
          .map((r) => r?.text || "")
          .filter(Boolean)
          .join(" ")
          .trim();
        words = chunkResults.flatMap((r) => r?.words || []);
        if (chunkResults.some((r) => r?.granularity === "word")) {
          timingGranularity = "word";
        } else if (chunkResults.some((r) => r?.granularity === "segment")) {
          timingGranularity = "segment";
        } else {
          timingGranularity = "none";
        }
      }
    }

    // Guard against silently truncated transcripts (would otherwise produce 1 clip)
    if (process.env.DEV_MOCK_AI !== "true" && durationSec > 120) {
      const lastEnd = words.length > 0 ? words[words.length - 1]!.e : 0;
      if (words.length === 0 || lastEnd < durationSec * 0.6) {
        throw new Error(
          `Transcript only covers ${Math.round(lastEnd)}s of ${Math.round(durationSec)}s of audio. Please try again.`,
        );
      }
    }

    if (!(await isActivePipelineRun(projectId, runId))) {
      progress.stop();
      console.log(
        `[worker:transcribe] Run ${runId} superseded before saving transcript for project ${projectId}`,
      );
      return;
    }

    await progress.emit(90, "Saving transcript timestamps...");
    const wordsKey = transcriptBlobKey(projectId);
    await putJsonToS3(wordsKey, { full_text: fullText, words });
    const lastEndSec = words.length > 0 ? words[words.length - 1]!.e : 0;
    await db
      .collection(COLLECTIONS.transcripts)
      .doc(projectId)
      .set({
        id: projectId,
        project_id: projectId,
        language,
        timing_granularity: timingGranularity,
        words_r2_key: wordsKey,
        word_count: words.length,
        last_end_sec: lastEndSec,
        updated_at: nowIso(),
      });

    progress.stop();
    await recordStageTiming({
      projectId,
      runId,
      stage: "transcribing",
      videoDurationSec: durationSec,
      queueWaitMs: options?.queueWaitMs,
      durationMs: Date.now() - stageStartedAtMs,
      outcome: "completed",
    });
    await clearStageStart(projectId, runId);
    const advanced = await reportStageProgress(
      projectId,
      "analyzing",
      5,
      "Preparing highlight detection...",
      { runId },
    );
    if (!advanced) {
      return;
    }

    await addMediaFastJobSafe(
      "analyze",
      { projectId, ...(runId ? { runId } : {}) },
      runId ? { jobId: `analyze-${projectId}-${runId}` } : undefined,
    );
  } catch (err) {
    progress.stop();
    await recordStageTiming({
      projectId,
      runId,
      stage: "transcribing",
      videoDurationSec: knownDurationSec,
      queueWaitMs: options?.queueWaitMs,
      durationMs: Date.now() - stageStartedAtMs,
      outcome: "failed",
    });
    if (isFinalAttempt) {
      await clearStageStart(projectId, runId);
      const message = err instanceof Error ? err.message : String(err);
      await markProjectFailed(projectId, message, { runId });
    }
    throw err;
  } finally {
    progress.stop();
    await rm(workDir, { recursive: true, force: true });
  }
}

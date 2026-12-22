import { createReadStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Groq from "groq-sdk";
import {
  type TranscribeJobPayload,
  type TranscriptTimingGranularity,
  type WordToken,
} from "@clipstack/shared";
import { downloadObjectToFile } from "@clipstack/shared/storage";
import { checkProjectCreditBalanceBeforeAnalysis } from "../credits.js";
import { ensureWorkerSchema, pool } from "../db.js";
import { mediaFastQueue, publishProjectEvent } from "../redis.js";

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

export async function processTranscribeJob(
  payload: TranscribeJobPayload,
): Promise<void> {
  const { projectId } = payload;
  const workDir = path.join(os.tmpdir(), "jobs", `transcribe-${projectId}`);

  try {
    await ensureWorkerSchema();
    const projectRes = await pool.query<{
      id: string;
      user_id: string;
      audio_r2_key: string | null;
      duration_sec: string | null;
    }>(
      "SELECT id, user_id, audio_r2_key, duration_sec FROM projects WHERE id = $1",
      [projectId],
    );
    const project = projectRes.rows[0];
    if (!project || !project.audio_r2_key) {
      throw new Error(`Project audio missing for project ${projectId}`);
    }

    const emitTranscribeProgress = async (
      percent: number,
      stageLabel: string,
    ) => {
      await publishProjectEvent({
        type: "project.status",
        projectId,
        status: "transcribing",
        percent,
        stageLabel,
        timestamp: new Date().toISOString(),
      }).catch(() => {});
    };

    const durationSec = Number.parseFloat(project.duration_sec ?? "0") || 0;
    await checkProjectCreditBalanceBeforeAnalysis(projectId, durationSec || 60);
    await emitTranscribeProgress(15, "Downloading audio track...");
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

      await emitTranscribeProgress(40, "Transcribing speech with Whisper...");
      const groq = new Groq({ apiKey });
      const whisperModel =
        process.env.GROQ_WHISPER_MODEL || "whisper-large-v3-turbo";

      const response = (await groq.audio.transcriptions.create({
        file: createReadStream(audioPath),
        model: whisperModel,
        response_format: "verbose_json",
        timestamp_granularities: ["word", "segment"],
      })) as unknown as GroqVerboseTranscription;

      language = response.language || "en";
      fullText = (response.text || "").trim();

      if (Array.isArray(response.words) && response.words.length > 0) {
        words = response.words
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
            const s = Number(Math.max(0, token.start!).toFixed(3));
            const e = Number(Math.max(s + 0.02, token.end!).toFixed(3));
            return {
              w: token.word!.trim(),
              s,
              e,
              startMs: Math.round(s * 1000),
              endMs: Math.round(e * 1000),
              granularity: "word" as const,
            };
          });
        timingGranularity = words.length > 0 ? "word" : "none";
      } else if (Array.isArray(response.segments) && response.segments.length > 0) {
        // Keep honest sentence/segment granularity instead of inventing fake word timestamps
        for (const seg of response.segments) {
          const segText = (seg.text || "").trim();
          if (!segText) continue;
          if (typeof seg.start !== "number" || typeof seg.end !== "number") {
            continue;
          }
          const s = Number(Math.max(0, seg.start).toFixed(3));
          const e = Number(Math.max(s + 0.1, seg.end).toFixed(3));
          words.push({
            w: segText,
            s,
            e,
            startMs: Math.round(s * 1000),
            endMs: Math.round(e * 1000),
            granularity: "segment",
          });
        }
        timingGranularity = words.length > 0 ? "segment" : "none";
      }
    }

    await emitTranscribeProgress(90, "Saving transcript timestamps...");
    await pool.query(
      `INSERT INTO transcripts (project_id, language, full_text, words, timing_granularity)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       ON CONFLICT (project_id)
       DO UPDATE SET language = EXCLUDED.language, full_text = EXCLUDED.full_text, words = EXCLUDED.words, timing_granularity = EXCLUDED.timing_granularity`,
      [projectId, language, fullText, JSON.stringify(words), timingGranularity],
    );

    await pool.query(
      "UPDATE projects SET status = 'analyzing', error_message = NULL WHERE id = $1",
      [projectId],
    );

    await publishProjectEvent({
      type: "project.status",
      projectId,
      status: "analyzing",
      percent: 5,
      stageLabel: "Preparing highlight detection...",
      timestamp: new Date().toISOString(),
    });

    await mediaFastQueue.add("analyze", { projectId });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await pool.query(
      "UPDATE projects SET status = 'failed', error_message = $1 WHERE id = $2",
      [message.slice(0, 1000), projectId],
    );
    await publishProjectEvent({
      type: "project.status",
      projectId,
      status: "failed",
      errorMessage: message,
      timestamp: new Date().toISOString(),
    });
    throw err;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

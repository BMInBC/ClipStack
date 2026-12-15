import { createReadStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Groq from "groq-sdk";
import {
  type TranscribeJobPayload,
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
    return { w, s, e };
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

    if (process.env.DEV_MOCK_AI === "true") {
      const mock = buildMockTranscript(durationSec);
      language = mock.language;
      fullText = mock.fullText;
      words = mock.words;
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
              typeof token.end === "number",
          )
          .map((token) => ({
            w: token.word!.trim(),
            s: Number(Math.max(0, token.start!).toFixed(3)),
            e: Number(
              Math.max(token.start! + 0.02, token.end!).toFixed(3),
            ),
          }));
      } else if (Array.isArray(response.segments)) {
        // Fallback: interpolate word timings from segments if Whisper omits words
        for (const seg of response.segments) {
          const segWords = (seg.text || "").trim().split(/\s+/).filter(Boolean);
          if (segWords.length === 0) continue;
          const start = seg.start ?? 0;
          const end = Math.max(start + 0.1, seg.end ?? start + 1);
          const perWord = (end - start) / segWords.length;
          segWords.forEach((w, idx) => {
            words.push({
              w,
              s: Number((start + idx * perWord).toFixed(3)),
              e: Number((start + (idx + 1) * perWord).toFixed(3)),
            });
          });
        }
      }
    }

    await emitTranscribeProgress(90, "Saving word timestamps...");
    await pool.query(
      `INSERT INTO transcripts (project_id, language, full_text, words)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (project_id)
       DO UPDATE SET language = EXCLUDED.language, full_text = EXCLUDED.full_text, words = EXCLUDED.words`,
      [projectId, language, fullText, JSON.stringify(words)],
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

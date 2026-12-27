import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  isLegacyYoutubeImportEnabled,
  type YoutubeImportJobPayload,
} from "@clipstack/shared";
import { COLLECTIONS, nowIso } from "@clipstack/shared/firestore";
import { uploadFileToS3 } from "@clipstack/shared/storage";
import { db } from "../db.js";
import { mediaFastQueue, publishProjectEvent } from "../redis.js";

const MAX_DURATION_SEC = Number.parseInt(
  process.env.MAX_VIDEO_DURATION_SEC || "3600",
  10,
);

export function resolveYtDlpBin(): string {
  const configured = process.env.YTDLP_BIN?.trim();
  if (configured) return configured;

  const localAppData = process.env.LOCALAPPDATA || "";
  const wingetLink = path.join(
    localAppData,
    "Microsoft",
    "WinGet",
    "Links",
    "yt-dlp.exe",
  );
  if (localAppData && existsSync(wingetLink)) {
    return wingetLink;
  }

  const wingetPkgsDir = path.join(
    localAppData,
    "Microsoft",
    "WinGet",
    "Packages",
  );
  if (localAppData && existsSync(wingetPkgsDir)) {
    try {
      const entries = readdirSync(wingetPkgsDir);
      for (const entry of entries) {
        if (entry.toLowerCase().startsWith("yt-dlp")) {
          const candidate = path.join(wingetPkgsDir, entry, "yt-dlp.exe");
          if (existsSync(candidate)) {
            return candidate;
          }
        }
      }
    } catch {
      // fall back to PATH lookup
    }
  }

  return "yt-dlp";
}

export async function runYtDlp(
  args: string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  const bin = resolveYtDlpBin();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      signal: controller.signal,
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 8000) {
        stderr = stderr.slice(-8000);
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      if (controller.signal.aborted) {
        reject(
          new Error(`yt-dlp timed out after ${Math.round(timeoutMs / 1000)}s`),
        );
        return;
      }
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(
          new Error(
            `yt-dlp failed (exit ${code}): ${stderr.slice(-1500).trim() || "Unknown error"}`,
          ),
        );
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

export async function processYoutubeImportJob(
  payload: YoutubeImportJobPayload,
): Promise<void> {
  const { projectId, url } = payload;

  if (!isLegacyYoutubeImportEnabled()) {
    const message =
      "Legacy YouTube import is disabled by feature flag. Download your own video from YouTube Studio or Google Takeout and upload the file directly.";
    await db
      .collection(COLLECTIONS.projects)
      .doc(projectId)
      .update({ status: "failed", error_message: message, updated_at: nowIso() })
      .catch(() => {});
    await publishProjectEvent({
      type: "project.status",
      projectId,
      status: "failed",
      errorMessage: message,
      timestamp: new Date().toISOString(),
    });
    throw new Error(message);
  }

  const workDir = path.join(os.tmpdir(), "jobs", `youtube-${projectId}`);

  try {
    const projectSnap = await db.collection(COLLECTIONS.projects).doc(projectId).get();
    if (!projectSnap.exists) {
      throw new Error(`Project not found: ${projectId}`);
    }
    const project = projectSnap.data() as { title?: string };

    await db.collection(COLLECTIONS.projects).doc(projectId).update({
      status: "ingesting",
      error_message: null,
      updated_at: nowIso(),
    });
    await publishProjectEvent({
      type: "project.status",
      projectId,
      status: "ingesting",
      timestamp: new Date().toISOString(),
    });

    // Fetch metadata first so we can auto-fill title and enforce MAX_DURATION_SEC before downloading
    const metaRun = await runYtDlp(
      ["--dump-single-json", "--no-playlist", "--no-warnings", url],
      45 * 1000,
    );

    const meta = JSON.parse(metaRun.stdout) as {
      title?: string;
      duration?: number;
    };

    if (
      typeof meta.duration === "number" &&
      Number.isFinite(meta.duration) &&
      meta.duration > MAX_DURATION_SEC
    ) {
      throw new Error(
        `YouTube video duration (${Math.round(meta.duration)}s) exceeds maximum allowed (${MAX_DURATION_SEC}s).`,
      );
    }

    if (
      project.title === "YouTube Video Import" &&
      typeof meta.title === "string" &&
      meta.title.trim().length > 0
    ) {
      await db.collection(COLLECTIONS.projects).doc(projectId).update({
        title: meta.title.trim().slice(0, 160),
        updated_at: nowIso(),
      });
    }

    await mkdir(workDir, { recursive: true });
    const outputPath = path.join(workDir, "source.mp4");

    await runYtDlp(
      [
        "--no-playlist",
        "--no-warnings",
        "-f",
        "bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best[height<=1080][ext=mp4]/best[height<=1080]/best",
        "--merge-output-format",
        "mp4",
        "-o",
        outputPath,
        url,
      ],
      10 * 60 * 1000,
    );

    const sourceKey = `raw/${projectId}/youtube.mp4`;
    await uploadFileToS3(sourceKey, outputPath, "video/mp4");

    await db.collection(COLLECTIONS.projects).doc(projectId).update({
      source_r2_key: sourceKey,
      updated_at: nowIso(),
    });

    await mediaFastQueue.add("ingest", { projectId });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await db
      .collection(COLLECTIONS.projects)
      .doc(projectId)
      .update({
        status: "failed",
        error_message: message.slice(0, 1000),
        updated_at: nowIso(),
      })
      .catch(() => {});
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

import { spawn } from "node:child_process";

export interface ProbeMetadata {
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  hasVideoStream: boolean;
  formatName: string;
  videoCodec: string;
  audioCodec: string | null;
  sizeBytes: number;
}

function parseFrameRate(raw: string | undefined): number {
  if (!raw) return 30;
  const parts = raw.split("/");
  if (parts.length === 2) {
    const num = Number.parseFloat(parts[0]!);
    const den = Number.parseFloat(parts[1]!);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0) {
      return Number(Math.min(240, Math.max(1, num / den)).toFixed(3));
    }
  }
  const single = Number.parseFloat(raw);
  if (Number.isFinite(single) && single > 0) {
    return Number(Math.min(240, Math.max(1, single)).toFixed(3));
  }
  return 30;
}

export async function runFfprobe(
  filePath: string,
  timeoutMs = 30_000,
): Promise<ProbeMetadata> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "ffprobe",
      [
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        filePath,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // process already exited
      }
      const err = new Error(
        `ffprobe timed out after ${Math.round(timeoutMs / 1000)}s`,
      );
      (err as { code?: string }).code = "ETIMEDOUT";
      finish(() => reject(err));
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => finish(() => reject(err)));
    child.on("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(() =>
          reject(
            new Error(`ffprobe exited with code ${code}: ${stderr.trim()}`),
          ),
        );
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as {
          format?: { duration?: string; format_name?: string; size?: string };
          streams?: Array<{
            codec_type?: string;
            codec_name?: string;
            width?: number;
            height?: number;
            duration?: string;
            r_frame_rate?: string;
            avg_frame_rate?: string;
          }>;
        };
        const videoStream = parsed.streams?.find((s) => s.codec_type === "video");
        const audioStream = parsed.streams?.find((s) => s.codec_type === "audio");
        const durationRaw =
          parsed.format?.duration ?? videoStream?.duration ?? "0";
        const durationSec = Number.parseFloat(durationRaw);
        const width = videoStream?.width ?? 1920;
        const height = videoStream?.height ?? 1080;
        const fps = parseFrameRate(
          videoStream?.avg_frame_rate || videoStream?.r_frame_rate,
        );
        const sizeBytes = Number.parseInt(parsed.format?.size ?? "0", 10) || 0;

        if (!Number.isFinite(durationSec) || durationSec <= 0) {
          finish(() =>
            reject(
              new Error("Could not determine valid media duration from ffprobe"),
            ),
          );
          return;
        }
        finish(() =>
          resolve({
            durationSec: Number(durationSec.toFixed(2)),
            width,
            height,
            fps,
            hasVideoStream: Boolean(videoStream),
            formatName: parsed.format?.format_name ?? "",
            videoCodec: (videoStream?.codec_name ?? "").toLowerCase(),
            audioCodec: audioStream?.codec_name
              ? audioStream.codec_name.toLowerCase()
              : null,
            sizeBytes,
          }),
        );
      } catch (err) {
        finish(() =>
          reject(new Error(`Failed to parse ffprobe output: ${String(err)}`)),
        );
      }
    });
  });
}

export class FfmpegCancelledError extends Error {
  readonly code = "RENDER_CANCELLED";
  constructor(message = "FFmpeg render cancelled") {
    super(message);
    this.name = "FfmpegCancelledError";
  }
}

export interface RunFfmpegOptions {
  args: string[];
  timeoutMs?: number;
  onProgressUs?: (outTimeUs: number) => void;
  /** Optional external AbortSignal to immediately stop FFmpeg on user cancellation. */
  signal?: AbortSignal;
}

export async function runFfmpeg(options: RunFfmpegOptions): Promise<void> {
  const { args, timeoutMs = 5 * 60 * 1000, onProgressUs, signal } = options;
  if (signal?.aborted) {
    throw new FfmpegCancelledError();
  }
  const controller = new AbortController();
  let timedOut = false;
  let cancelled = false;

  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, {
      stdio: ["ignore", "pipe", "pipe"],
      signal: controller.signal,
    });

    let stderr = "";
    let stdoutBuffer = "";
    let settled = false;
    const onExternalAbort = () => {
      cancelled = true;
      controller.abort();
      const forceKill = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // process already exited
        }
      }, 2000);
      forceKill.unref?.();
    };
    if (signal) {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener("abort", onExternalAbort);
      }
      fn();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      const forceKill = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // process already exited
        }
      }, 5000);
      forceKill.unref?.();
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (!onProgressUs) return;
      stdoutBuffer += chunk.toString("utf8");
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("out_time_us=")) {
          const raw = line.slice("out_time_us=".length).trim();
          const value = Number.parseInt(raw, 10);
          if (Number.isFinite(value) && value >= 0) {
            onProgressUs(value);
          }
        }
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 8000) {
        stderr = stderr.slice(-8000);
      }
    });

    child.on("error", (err) => {
      if (cancelled) {
        finish(() => reject(new FfmpegCancelledError()));
        return;
      }
      if (timedOut) {
        const timeoutErr = new Error(
          `ffmpeg timed out after ${Math.round(timeoutMs / 1000)}s`,
        );
        (timeoutErr as { code?: string }).code = "ETIMEDOUT";
        finish(() => reject(timeoutErr));
        return;
      }
      finish(() => reject(err));
    });

    child.on("close", (code) => {
      if (cancelled) {
        finish(() => reject(new FfmpegCancelledError()));
        return;
      }
      if (timedOut) {
        const timeoutErr = new Error(
          `ffmpeg timed out after ${Math.round(timeoutMs / 1000)}s`,
        );
        (timeoutErr as { code?: string }).code = "ETIMEDOUT";
        finish(() => reject(timeoutErr));
        return;
      }
      if (code !== 0) {
        finish(() =>
          reject(
            new Error(
              `ffmpeg exited with code ${code}: ${stderr.slice(-1500).trim()}`,
            ),
          ),
        );
        return;
      }
      finish(() => resolve());
    });
  });
}

/**
 * Escapes a filesystem path for use inside an FFmpeg filtergraph option value
 * (handles Windows backslashes/colons and single quotes).
 */
export function escapeFilterPath(filePath: string): string {
  return filePath
    .replace(/\\/g, "/")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\\'");
}

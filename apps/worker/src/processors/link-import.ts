import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import {
  getImportConfig,
  type ImportSourceKind,
  type LinkImportJobPayload,
  matchesDomainList,
  resolveAndValidateHost,
} from "@clipstack/shared";
import { COLLECTIONS, nowIso } from "@clipstack/shared/firestore";
import { uploadFileMultipartToS3 } from "@clipstack/shared/storage";
import { db } from "../db.js";
import { runFfprobe } from "../ffmpeg.js";
import { mediaFastQueue, publishProjectEvent } from "../redis.js";

const MAX_DURATION_SEC = Number.parseInt(
  process.env.MAX_VIDEO_DURATION_SEC || "3600",
  10,
);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const REJECTED_MIME_PREFIXES = [
  "text/",
  "application/json",
  "application/xml",
  "application/xhtml+xml",
  "application/vnd.apple.mpegurl",
  "application/x-mpegurl",
  "audio/mpegurl",
];

function parseContentType(rawHeader: string | string[] | undefined): string {
  const raw = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!raw) return "";
  return raw.split(";")[0]?.trim().toLowerCase() ?? "";
}

function isAllowedContentType(
  contentType: string,
  sourceKind: ImportSourceKind,
): { ok: true } | { ok: false; reason: string } {
  if (
    REJECTED_MIME_PREFIXES.some((prefix) => contentType.startsWith(prefix))
  ) {
    if (sourceKind === "google_drive" || sourceKind === "dropbox") {
      return {
        ok: false,
        reason: `The share link returned "${contentType || "non-video content"}" instead of a video file. Ensure sharing is set to "Anyone with the link" and points to a single file.`,
      };
    }
    return {
      ok: false,
      reason: `URL returned unsupported content type "${contentType || "unknown"}". Provide a direct link to a video file.`,
    };
  }

  if (sourceKind === "direct_video") {
    if (!contentType.startsWith("video/") || contentType === "video/mp2t") {
      return {
        ok: false,
        reason: `Direct link must return a video/* Content-Type (received "${contentType || "none"}").`,
      };
    }
    return { ok: true };
  }

  // Google Drive and Dropbox single-file downloads commonly serve video/* or application/octet-stream
  if (
    contentType.startsWith("video/") ||
    contentType === "application/octet-stream" ||
    contentType === "binary/octet-stream"
  ) {
    return { ok: true };
  }

  return {
    ok: false,
    reason: `Share link returned unexpected Content-Type "${contentType || "none"}".`,
  };
}

function resolveExtensionAndMime(
  formatName: string,
  contentType: string,
  displayUrl: string,
): { ext: string; mimeType: string } {
  const fmt = formatName.toLowerCase();
  if (fmt.includes("webm") || contentType === "video/webm") {
    return { ext: "webm", mimeType: "video/webm" };
  }
  if (fmt.includes("matroska") || contentType === "video/x-matroska") {
    return { ext: "mkv", mimeType: "video/x-matroska" };
  }
  const urlLower = displayUrl.toLowerCase();
  if (urlLower.endsWith(".mov") || contentType === "video/quicktime") {
    return { ext: "mov", mimeType: "video/quicktime" };
  }
  return { ext: "mp4", mimeType: "video/mp4" };
}

function extractFilenameFromHeadersOrUrl(
  contentDisposition: string | string[] | undefined,
  displayUrl: string,
): string | null {
  const rawCd = Array.isArray(contentDisposition)
    ? contentDisposition[0]
    : contentDisposition;
  if (rawCd) {
    const utfMatch = rawCd.match(/filename\*=UTF-8''([^;]+)/i);
    if (utfMatch?.[1]) {
      try {
        return decodeURIComponent(utfMatch[1].trim());
      } catch {
        // fall through
      }
    }
    const basicMatch = rawCd.match(/filename="?([^";]+)"?/i);
    if (basicMatch?.[1]) {
      return basicMatch[1].trim();
    }
  }

  try {
    const parsed = new URL(displayUrl);
    const base = path.posix.basename(parsed.pathname);
    if (base && base !== "/" && !["download", "uc", "open"].includes(base)) {
      return decodeURIComponent(base);
    }
  } catch {
    // ignore
  }
  return null;
}

interface SafeDownloadResult {
  bytesDownloaded: number;
  contentType: string;
  contentDisposition: string | string[] | undefined;
  finalUrl: string;
}

async function safeDownloadVideoFile(options: {
  initialUrl: string;
  destinationPath: string;
  sourceKind: ImportSourceKind;
  maxFileSizeBytes: number;
}): Promise<SafeDownloadResult> {
  const cfg = getImportConfig();
  const startedAt = Date.now();
  let currentUrlStr = options.initialUrl;

  for (let redirectCount = 0; redirectCount <= cfg.maxRedirects; redirectCount++) {
    let targetUrl: URL;
    try {
      targetUrl = new URL(currentUrlStr);
    } catch {
      throw new Error(`Invalid URL during download: ${currentUrlStr}`);
    }

    if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
      throw new Error(`Unsupported protocol: ${targetUrl.protocol}`);
    }

    if (matchesDomainList(targetUrl.hostname, cfg.blockedDomains)) {
      throw new Error(
        `Blocked domain "${targetUrl.hostname}" is not permitted for link import.`,
      );
    }

    // SSRF DNS + IP range check on every hop
    const resolved = await resolveAndValidateHost(targetUrl.hostname);

    const remainingTotalMs = cfg.totalTimeoutMs - (Date.now() - startedAt);
    if (remainingTotalMs <= 1000) {
      throw new Error("Link import exceeded maximum transfer time limit.");
    }

    const hopOutcome = await new Promise<
      | { kind: "redirect"; location: string }
      | { kind: "downloaded"; result: SafeDownloadResult }
    >((resolve, reject) => {
      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        clearTimeout(totalTimer);
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      const transport = targetUrl.protocol === "https:" ? https : http;
      const customLookup: http.AgentOptions["lookup"] = ((
        _hostname: string,
        lookupOpts: { all?: boolean } | ((...args: unknown[]) => void),
        cbArg?: (...args: unknown[]) => void,
      ) => {
        const callback =
          typeof lookupOpts === "function" ? lookupOpts : cbArg!;
        const wantsAll =
          typeof lookupOpts === "object" && Boolean(lookupOpts?.all);
        if (wantsAll) {
          callback(null, resolved.allAddresses);
        } else {
          callback(null, resolved.address, resolved.family);
        }
      }) as http.AgentOptions["lookup"];

      const reqOptions: https.RequestOptions = {
        method: "GET",
        headers: {
          "User-Agent": "ClipStack-Importer/1.0",
          Accept: "video/*,application/octet-stream;q=0.9,*/*;q=0.1",
        },
        lookup: customLookup,
        ...(targetUrl.protocol === "https:"
          ? { servername: targetUrl.hostname }
          : {}),
      };

      const req = transport.request(targetUrl, reqOptions);

      const connectTimer = setTimeout(() => {
        req.destroy(
          new Error(
            `Connection timed out after ${Math.round(cfg.connectTimeoutMs / 1000)}s`,
          ),
        );
      }, cfg.connectTimeoutMs);

      const totalTimer = setTimeout(() => {
        req.destroy(new Error("Download exceeded maximum allowed transfer time."));
      }, remainingTotalMs);

      req.on("socket", (socket) => {
        socket.once("connect", () => {
          clearTimeout(connectTimer);
        });
        socket.setTimeout(cfg.readTimeoutMs, () => {
          req.destroy(
            new Error(
              `Socket read timed out after ${Math.round(cfg.readTimeoutMs / 1000)}s of inactivity`,
            ),
          );
        });
      });

      req.on("error", fail);

      req.on("response", (res) => {
        clearTimeout(connectTimer);
        const status = res.statusCode ?? 0;

        if (REDIRECT_STATUSES.has(status)) {
          const loc = res.headers.location;
          res.resume();
          if (!loc) {
            fail(new Error(`Redirect HTTP ${status} missing Location header`));
            return;
          }
          if (redirectCount >= cfg.maxRedirects) {
            fail(
              new Error(
                `Exceeded maximum redirect limit (${cfg.maxRedirects})`,
              ),
            );
            return;
          }
          try {
            const nextUrl = new URL(loc, targetUrl).toString();
            settled = true;
            clearTimeout(totalTimer);
            resolve({ kind: "redirect", location: nextUrl });
          } catch {
            fail(new Error("Invalid redirect Location URL"));
          }
          return;
        }

        if (status < 200 || status >= 300) {
          res.resume();
          fail(new Error(`Remote server returned HTTP ${status}`));
          return;
        }

        const contentLengthRaw = res.headers["content-length"];
        if (contentLengthRaw) {
          const parsedLen = Number.parseInt(
            Array.isArray(contentLengthRaw)
              ? contentLengthRaw[0]!
              : contentLengthRaw,
            10,
          );
          if (Number.isFinite(parsedLen) && parsedLen > options.maxFileSizeBytes) {
            res.destroy();
            fail(
              new Error(
                `Remote video size (${Math.round(parsedLen / (1024 * 1024))} MiB) exceeds your plan's ${Math.round(options.maxFileSizeBytes / (1024 * 1024))} MiB limit.`,
              ),
            );
            return;
          }
        }

        const contentType = parseContentType(res.headers["content-type"]);
        const ctCheck = isAllowedContentType(contentType, options.sourceKind);
        if (!ctCheck.ok) {
          res.destroy();
          fail(new Error(ctCheck.reason));
          return;
        }

        const out = createWriteStream(options.destinationPath);
        let receivedBytes = 0;

        res.on("data", (chunk: Buffer) => {
          receivedBytes += chunk.length;
          if (receivedBytes > options.maxFileSizeBytes) {
            res.destroy();
            out.destroy();
            fail(
              new Error(
                `Download aborted: file exceeded your plan's ${Math.round(options.maxFileSizeBytes / (1024 * 1024))} MiB limit.`,
              ),
            );
          }
        });

        res.on("error", (err) => {
          out.destroy();
          fail(err);
        });

        out.on("error", (err) => {
          res.destroy();
          fail(err);
        });

        out.on("finish", () => {
          if (settled) return;
          if (receivedBytes <= 0) {
            fail(new Error("Downloaded file is empty (0 bytes)."));
            return;
          }
          settled = true;
          clearTimeout(totalTimer);
          resolve({
            kind: "downloaded",
            result: {
              bytesDownloaded: receivedBytes,
              contentType,
              contentDisposition: res.headers["content-disposition"],
              finalUrl: targetUrl.toString(),
            },
          });
        });

        res.pipe(out);
      });

      req.end();
    });

    if (hopOutcome.kind === "redirect") {
      currentUrlStr = hopOutcome.location;
      continue;
    }

    return hopOutcome.result;
  }

  throw new Error(`Exceeded maximum redirect limit (${cfg.maxRedirects})`);
}

export async function processLinkImportJob(
  payload: LinkImportJobPayload,
): Promise<void> {
  const { projectId, fetchUrl, displayUrl, sourceKind, maxFileSizeBytes } =
    payload;
  const workDir = path.join(os.tmpdir(), "jobs", `link-${projectId}`);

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

    await mkdir(workDir, { recursive: true });
    const tempPath = path.join(workDir, "source.bin");

    const downloaded = await safeDownloadVideoFile({
      initialUrl: fetchUrl,
      destinationPath: tempPath,
      sourceKind,
      maxFileSizeBytes,
    });

    // Probe before accepting into permanent chunked storage
    const probe = await runFfprobe(tempPath);
    if (!probe.hasVideoStream) {
      throw new Error(
        "The imported file does not contain a valid video stream.",
      );
    }
    if (probe.durationSec > MAX_DURATION_SEC) {
      throw new Error(
        `Video duration (${Math.round(probe.durationSec)}s) exceeds maximum allowed (${MAX_DURATION_SEC}s).`,
      );
    }

    if (project.title === "Link Video Import") {
      const candidateName = extractFilenameFromHeadersOrUrl(
        downloaded.contentDisposition,
        displayUrl,
      );
      if (candidateName) {
        const cleanTitle = candidateName
          .replace(/\.[^/.]+$/, "")
          .replace(/[_-]+/g, " ")
          .trim()
          .slice(0, 160);
        if (cleanTitle) {
          await db.collection(COLLECTIONS.projects).doc(projectId).update({
            title: cleanTitle,
            updated_at: nowIso(),
          });
        }
      }
    }

    const { ext, mimeType } = resolveExtensionAndMime(
      probe.formatName,
      downloaded.contentType,
      displayUrl,
    );
    const sourceKey = `raw/${projectId}/source.${ext}`;

    // Stream into S3 using the existing 10 MiB multipart chunked flow
    await uploadFileMultipartToS3(sourceKey, tempPath, mimeType);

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

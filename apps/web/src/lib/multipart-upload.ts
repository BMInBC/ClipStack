import {
  type UploadEtaState,
  UploadEtaTracker,
} from "@clipstack/shared";

export interface MultipartPartSpec {
  partNumber: number;
  url: string;
  /** Per-part presigned URL expiry (ms). Falls back to session.urlExpiresAtMs when unset. */
  expiresAtMs?: number;
}

/**
 * Adaptive multipart chunk sizing (all within R2/S3 5 MiB..5 GiB bounds):
 * - <= 500 MiB -> 8 MiB
 * - <= 2 GiB   -> 16 MiB
 * - <= 5 GiB   -> 32 MiB
 * - > 5 GiB (up to 10 GiB) -> 64 MiB (160 parts for a 10 GiB file)
 */
export function chooseUploadPartSizeBytes(sizeBytes: number): number {
  if (sizeBytes <= 500 * 1024 * 1024) return 8 * 1024 * 1024;
  if (sizeBytes <= 2 * 1024 * 1024 * 1024) return 16 * 1024 * 1024;
  if (sizeBytes <= 5 * 1024 * 1024 * 1024) return 32 * 1024 * 1024;
  return 64 * 1024 * 1024;
}

export interface ResumableUploadSession {
  fileKey: string;
  projectId: string;
  uploadId: string;
  partSize: number;
  parts: MultipartPartSpec[];
  urlExpiresAtMs: number;
  /** Map of partNumber -> ETag for every part that finished uploading cleanly */
  completedParts: Record<number, string>;
  failedPartNumbers: number[];
  highestPercent: number;
}

export type PartUploadErrorKind = "network" | "timeout" | "expired" | "http" | "aborted";

export class PartUploadError extends Error {
  readonly kind: PartUploadErrorKind;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(
    kind: PartUploadErrorKind,
    message: string,
    opts?: { status?: number; retryable?: boolean },
  ) {
    super(message);
    this.name = "PartUploadError";
    this.kind = kind;
    this.status = opts?.status;
    this.retryable = opts?.retryable ?? true;
  }
}

export interface PersistedUploadMeta {
  projectId: string;
  uploadId: string;
  partSize: number;
  fileKey: string;
  fileName: string;
  fileSize: number;
  fileLastModified?: number | null;
  uploadedParts: number;
  totalParts: number;
  percent: number;
  lastErrorReason: string | null;
  updatedAt: number;
}

export interface ExpectedUploadFileIdentity {
  fileName?: string | null;
  fileSize?: number | null;
  fileLastModified?: number | null;
}

export type ResumeFileMismatchField = "name" | "size" | "lastModified";

export type ResumeFileMatchResult =
  | { ok: true }
  | {
      ok: false;
      mismatchFields: ResumeFileMismatchField[];
      reason: string;
    };

/**
 * Verifies that a file chosen to resume an interrupted upload matches the
 * original file's identity (name, size, and lastModified when recorded).
 */
export function validateResumeFileMatch(
  picked: { name: string; size: number; lastModified: number },
  expected: ExpectedUploadFileIdentity | null | undefined,
): ResumeFileMatchResult {
  if (!expected) return { ok: true };

  const mismatchFields: ResumeFileMismatchField[] = [];
  if (
    typeof expected.fileName === "string" &&
    expected.fileName.trim().length > 0 &&
    picked.name !== expected.fileName
  ) {
    mismatchFields.push("name");
  }
  if (
    typeof expected.fileSize === "number" &&
    Number.isFinite(expected.fileSize) &&
    expected.fileSize > 0 &&
    picked.size !== expected.fileSize
  ) {
    mismatchFields.push("size");
  }
  if (
    typeof expected.fileLastModified === "number" &&
    Number.isFinite(expected.fileLastModified) &&
    expected.fileLastModified > 0 &&
    picked.lastModified !== expected.fileLastModified
  ) {
    mismatchFields.push("lastModified");
  }

  if (mismatchFields.length === 0) {
    return { ok: true };
  }

  const labelMap: Record<ResumeFileMismatchField, string> = {
    name: "file name",
    size: "file size",
    lastModified: "last modified time",
  };
  const labels = mismatchFields.map((f) => labelMap[f]).join(", ");
  const expectedNameHint = expected.fileName ? ` ("${expected.fileName}")` : "";
  return {
    ok: false,
    mismatchFields,
    reason: `Selected file doesn't match the original upload${expectedNameHint} — different ${labels}. Please select the exact same file to resume.`,
  };
}

const RESUMABLE_UPLOADS_STORAGE_KEY = "clipstack.resumableUploads.v1";
const RESUMABLE_UPLOAD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export function readPersistedUploadMetas(): Record<string, PersistedUploadMeta> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(RESUMABLE_UPLOADS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const now = Date.now();
    const cleaned: Record<string, PersistedUploadMeta> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, PersistedUploadMeta>)) {
      if (v && typeof v.updatedAt === "number" && now - v.updatedAt < RESUMABLE_UPLOAD_MAX_AGE_MS) {
        cleaned[k] = v;
      }
    }
    return cleaned;
  } catch {
    return {};
  }
}

export function savePersistedUploadMeta(meta: PersistedUploadMeta): void {
  if (typeof window === "undefined") return;
  try {
    const map = readPersistedUploadMetas();
    map[meta.projectId] = meta;
    window.localStorage.setItem(RESUMABLE_UPLOADS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota/privacy errors
  }
}

export function clearPersistedUploadMeta(projectId: string): void {
  if (typeof window === "undefined") return;
  try {
    const map = readPersistedUploadMetas();
    if (!(projectId in map)) return;
    delete map[projectId];
    window.localStorage.setItem(RESUMABLE_UPLOADS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

export function makeUploadFileKey(file: {
  name: string;
  size: number;
  lastModified: number;
}): string {
  return `${file.name}:${file.size}:${file.lastModified}`;
}

export interface UploadPartXhrOptions {
  /** Abort only if zero bytes progress for this long (never a hard wall-clock cutoff) */
  stallTimeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Uploads a single multipart chunk using XMLHttpRequest.
 * Intentionally sets `xhr.timeout = 0` so slow-but-active connections are never cut off
 * mid-transfer, and uses a progress-resetting stall watchdog instead.
 */
export function uploadPartXhr(
  url: string,
  blob: Blob,
  onProgress: (loadedBytes: number) => void,
  opts?: UploadPartXhrOptions,
): Promise<string> {
  const stallTimeoutMs = opts?.stallTimeoutMs ?? 45_000;
  const signal = opts?.signal;

  return new Promise<string>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new PartUploadError("aborted", "Upload paused", { retryable: false }));
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url, true);
    xhr.timeout = 0;

    let settled = false;
    let lastLoaded = 0;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;

    const clearWatchdog = () => {
      if (stallTimer !== null) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    };

    const cleanupSignal = () => {
      if (signal) {
        signal.removeEventListener("abort", handleAbort);
      }
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      clearWatchdog();
      cleanupSignal();
      reject(err);
    };

    const finishResolve = (etag: string) => {
      if (settled) return;
      settled = true;
      clearWatchdog();
      cleanupSignal();
      resolve(etag);
    };

    const handleAbort = () => {
      try {
        xhr.abort();
      } catch {
        // ignore abort errors
      }
      finishReject(
        new PartUploadError("aborted", "Upload paused", { retryable: false }),
      );
    };
    if (signal) {
      signal.addEventListener("abort", handleAbort, { once: true });
    }

    const resetWatchdog = () => {
      clearWatchdog();
      stallTimer = setTimeout(() => {
        if (settled) return;
        try {
          xhr.abort();
        } catch {
          // ignore abort errors
        }
        finishReject(
          new PartUploadError(
            "timeout",
            `Chunk upload stalled with no progress for ${Math.round(stallTimeoutMs / 1000)}s`,
            { retryable: true },
          ),
        );
      }, stallTimeoutMs);
    };

    resetWatchdog();

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) {
        if (ev.loaded > lastLoaded) {
          lastLoaded = ev.loaded;
          resetWatchdog();
        }
        onProgress(ev.loaded);
      }
    };

    xhr.onload = () => {
      const status = xhr.status;
      if (status >= 200 && status < 300) {
        const rawEtag =
          xhr.getResponseHeader("ETag") || xhr.getResponseHeader("etag");
        if (!rawEtag || !rawEtag.trim()) {
          finishReject(
            new PartUploadError(
              "http",
              "Upload succeeded but storage did not return an ETag header (check R2 CORS ExposeHeaders).",
              { status, retryable: false },
            ),
          );
          return;
        }
        finishResolve(rawEtag.trim());
        return;
      }

      const bodyText = typeof xhr.responseText === "string" ? xhr.responseText : "";
      const looksExpired =
        status === 403 ||
        (status === 400 && /expired|expiredtoken|request has expired/i.test(bodyText));

      if (looksExpired) {
        finishReject(
          new PartUploadError("expired", `Upload link expired (HTTP ${status})`, {
            status,
            retryable: true,
          }),
        );
        return;
      }

      if (status === 0) {
        finishReject(
          new PartUploadError("network", "Network error during chunk upload", {
            status: 0,
            retryable: true,
          }),
        );
        return;
      }

      const retryable = status === 429 || status === 408 || status >= 500;
      finishReject(
        new PartUploadError("http", `Chunk upload failed with HTTP ${status}`, {
          status,
          retryable,
        }),
      );
    };

    xhr.onerror = () => {
      finishReject(
        new PartUploadError("network", "Network error during chunk upload", {
          status: xhr.status || 0,
          retryable: true,
        }),
      );
    };

    xhr.ontimeout = () => {
      finishReject(
        new PartUploadError("timeout", "Chunk upload timed out", {
          retryable: true,
        }),
      );
    };

    xhr.send(blob);
  });
}

export interface MultipartUploadProgress {
  percent: number;
  uploadedParts: number;
  totalParts: number;
  bytesSent: number;
  totalBytes: number;
  etaState: UploadEtaState;
  etaLabel: string;
  speedBytesPerSec: number | null;
  statusText: string;
}

export interface MultipartUploadRunResult {
  completedAll: boolean;
  aborted: boolean;
  uploadedParts: number;
  totalParts: number;
  failedPartNumbers: number[];
  lastErrorMessage: string | null;
  pausedForOffline: boolean;
  session: ResumableUploadSession;
}

export interface RunMultipartUploadParams {
  file: Pick<Blob, "slice" | "size">;
  session: ResumableUploadSession;
  signal?: AbortSignal;
  uploadPart?: (
    url: string,
    blob: Blob,
    onProgress: (loadedBytes: number) => void,
    opts?: UploadPartXhrOptions,
  ) => Promise<string>;
  refreshPartUrl: (
    partNumber: number,
  ) => Promise<{ url: string; expiresAt?: string }>;
  /** At most 2 concurrent uploads by default to avoid saturating uplinks / triggering R2 resets */
  maxConcurrency?: number;
  /** Drop concurrency to 1 after repeated failures */
  degradedConcurrency?: number;
  degradeAfterFailures?: number;
  /** Retries after initial attempt (5 = up to 6 attempts per part) */
  maxRetriesPerPart?: number;
  /** Base exponential delay in ms (1.5s, 3s, 6s, 12s, 24s) */
  baseRetryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  isOnline?: () => boolean;
  waitForOnline?: (timeoutMs: number) => Promise<boolean>;
  stallTimeoutMs?: number;
  onProgress?: (info: MultipartUploadProgress) => void;
  onSessionUpdate?: (session: ResumableUploadSession) => void;
}

function classifyRetryable(err: unknown): {
  isExpired: boolean;
  retryable: boolean;
  message: string;
} {
  if (err instanceof PartUploadError) {
    return {
      isExpired: err.kind === "expired",
      retryable: err.retryable,
      message: err.message,
    };
  }
  const msg = err instanceof Error ? err.message : String(err);
  const isExpired = /403|expired|expiredtoken/i.test(msg);
  return {
    isExpired,
    retryable: true,
    message: msg || "Network error during chunk upload",
  };
}

/**
 * Resumable multipart uploader:
 * - Caps concurrency at 2 parts (drops to 1 after repeated failures)
 * - Retries each failed part up to 5 times with increasing exponential delays
 * - Refreshes presigned part URLs before expiry, on 403/expired, and after repeated failures
 * - Keeps all successful parts even if another part fails (never aborts the whole upload)
 */
export async function runMultipartUpload(
  params: RunMultipartUploadParams,
): Promise<MultipartUploadRunResult> {
  const {
    file,
    session,
    signal,
    uploadPart = uploadPartXhr,
    refreshPartUrl,
    maxConcurrency = 2,
    degradedConcurrency = 1,
    degradeAfterFailures = 2,
    maxRetriesPerPart = 4,
    baseRetryDelayMs = 1500,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = () => Date.now(),
    isOnline = () =>
      typeof navigator === "undefined" ? true : navigator.onLine !== false,
    waitForOnline = (timeoutMs: number) =>
      new Promise<boolean>((resolve) => {
        if (typeof window === "undefined" || (typeof navigator !== "undefined" && navigator.onLine)) {
          resolve(true);
          return;
        }
        let settled = false;
        const done = (online: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          window.removeEventListener("online", onOnline);
          resolve(online);
        };
        const onOnline = () => done(true);
        const timer = setTimeout(() => done(false), timeoutMs);
        window.addEventListener("online", onOnline, { once: true });
      }),
    stallTimeoutMs,
    onProgress,
    onSessionUpdate,
  } = params;

  const totalParts = session.parts.length;
  const partSizes = session.parts.map((p) => {
    const start = (p.partNumber - 1) * session.partSize;
    const end = Math.min(file.size, start + session.partSize);
    return Math.max(0, end - start);
  });

  const inFlightLoaded = new Map<number, number>();
  // High-water mark of unique uploaded bytes per incomplete part so retried
  // chunks are never counted twice in progress, MB sent, or 15s speed.
  const maxLoadedByPart = new Map<number, number>();
  const retryingParts = new Set<number>();
  let highestPercent = session.highestPercent ?? 0;

  const getUploadedPartsCount = () => Object.keys(session.completedParts).length;

  const computeUniqueBytesSent = () => {
    let loaded = 0;
    for (let i = 0; i < session.parts.length; i++) {
      const partNumber = session.parts[i]!.partNumber;
      const partSize = partSizes[i]!;
      if (session.completedParts[partNumber]) {
        loaded += partSize;
      } else {
        loaded += Math.min(partSize, maxLoadedByPart.get(partNumber) ?? 0);
      }
    }
    return Math.min(file.size, loaded);
  };

  const startedAtMs = now();
  const initialCompletedBytes = computeUniqueBytesSent();
  const etaTracker = new UploadEtaTracker({
    totalBytes: file.size,
    initialBytes: initialCompletedBytes,
    startedAtMs,
  });

  let lastStatusText = "Uploading your video...";

  const emitProgress = (statusText?: string) => {
    if (statusText !== undefined) {
      lastStatusText = statusText;
    }
    const ts = now();
    const uniqueBytes = computeUniqueBytesSent();
    etaTracker.record(uniqueBytes, ts);

    const pct = Math.min(
      99,
      Math.round((uniqueBytes / Math.max(1, file.size)) * 100),
    );
    if (pct > highestPercent) {
      highestPercent = pct;
      session.highestPercent = pct;
    }

    const eta = etaTracker.snapshot(ts, {
      retrying: retryingParts.size > 0,
      percentOverride: highestPercent,
    });

    onProgress?.({
      percent: highestPercent,
      uploadedParts: getUploadedPartsCount(),
      totalParts,
      bytesSent: uniqueBytes,
      totalBytes: file.size,
      etaState: eta.state,
      etaLabel: eta.label,
      speedBytesPerSec: eta.speedBytesPerSec,
      statusText: lastStatusText,
    });
  };

  const pendingIndices: number[] = [];
  for (let i = 0; i < session.parts.length; i++) {
    const pn = session.parts[i]!.partNumber;
    if (!session.completedParts[pn]) {
      pendingIndices.push(i);
    }
  }

  if (pendingIndices.length === 0) {
    session.failedPartNumbers = [];
    emitProgress("Finishing upload...");
    return {
      completedAll: true,
      uploadedParts: getUploadedPartsCount(),
      totalParts,
      failedPartNumbers: [],
      lastErrorMessage: null,
      pausedForOffline: false,
      aborted: false,
      session,
    };
  }

  const EXPIRY_REFRESH_MARGIN_MS = 120_000;
  const REFRESH_URL_TIMEOUT_MS = 15_000;
  let failureCount = 0;
  let currentConcurrency = Math.max(1, Math.min(maxConcurrency, pendingIndices.length));
  const failedPartNumbers: number[] = [];
  let lastErrorMessage: string | null = null;
  let pausedForOffline = false;
  let activeAttempts = 0;
  const slotWaiters: Array<() => void> = [];

  const acquireAttemptSlot = async (): Promise<void> => {
    if (activeAttempts < currentConcurrency) {
      activeAttempts += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      slotWaiters.push(resolve);
    });
  };

  const releaseAttemptSlot = () => {
    activeAttempts -= 1;
    while (activeAttempts < currentConcurrency && slotWaiters.length > 0) {
      const next = slotWaiters.shift()!;
      activeAttempts += 1;
      next();
    }
  };

  const maybeRefreshUrl = async (part: MultipartPartSpec, force: boolean) => {
    const partExpiresAtMs = part.expiresAtMs ?? session.urlExpiresAtMs;
    const missingUrl = !part.url || !part.url.trim();
    const expiringSoon =
      now() >= partExpiresAtMs - EXPIRY_REFRESH_MARGIN_MS;
    if (!force && !missingUrl && !expiringSoon) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const fresh = await Promise.race([
        refreshPartUrl(part.partNumber),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              new PartUploadError(
                "timeout",
                "Timed out refreshing upload link",
                { retryable: true },
              ),
            );
          }, REFRESH_URL_TIMEOUT_MS);
        }),
      ]);
      part.url = fresh.url;
      if (fresh.expiresAt) {
        const parsed = Date.parse(fresh.expiresAt);
        if (Number.isFinite(parsed)) {
          // Track expiry per part so refreshing part 1 never masks expired URLs
          // on remaining parts during multi-hour 10 GiB uploads.
          part.expiresAtMs = parsed;
        }
      } else {
        part.expiresAtMs = now() + 6 * 3600 * 1000;
      }
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  const totalAttemptsPerPart = maxRetriesPerPart + 1;

  const uploadSinglePart = async (partIdx: number) => {
    if (signal?.aborted) return;
    const part = session.parts[partIdx]!;
    const start = (part.partNumber - 1) * session.partSize;
    const end = Math.min(file.size, start + session.partSize);
    const chunk = file.slice(start, end);

    let retriesUsed = 0;
    while (true) {
      if (signal?.aborted) return;
      const attemptNum = retriesUsed + 1;
      await acquireAttemptSlot();
      if (signal?.aborted) {
        releaseAttemptSlot();
        return;
      }
      let slotHeld = true;
      const releaseOnce = () => {
        if (slotHeld) {
          slotHeld = false;
          releaseAttemptSlot();
        }
      };
      try {
        await maybeRefreshUrl(part, false);
        if (signal?.aborted) return;
        const attemptStatus =
          retriesUsed > 0
            ? `Retrying part ${part.partNumber}/${totalParts} (attempt ${attemptNum}/${totalAttemptsPerPart})...`
            : currentConcurrency < maxConcurrency
              ? `Uploading part ${part.partNumber}/${totalParts} (single stream for stability)...`
              : "Uploading your video...";
        emitProgress(attemptStatus);

        const etag = await uploadPart(
          part.url,
          chunk,
          (loaded) => {
            const safeLoaded = Math.max(0, Math.min(partSizes[partIdx]!, loaded));
            inFlightLoaded.set(part.partNumber, safeLoaded);
            const prevMax = maxLoadedByPart.get(part.partNumber) ?? 0;
            if (safeLoaded > prevMax) {
              maxLoadedByPart.set(part.partNumber, safeLoaded);
            }
            if (safeLoaded > 0 && retryingParts.has(part.partNumber)) {
              retryingParts.delete(part.partNumber);
            }
            emitProgress(attemptStatus);
          },
          {
            ...(stallTimeoutMs !== undefined ? { stallTimeoutMs } : {}),
            ...(signal ? { signal } : {}),
          },
        );

        inFlightLoaded.delete(part.partNumber);
        maxLoadedByPart.delete(part.partNumber);
        retryingParts.delete(part.partNumber);
        session.completedParts[part.partNumber] = etag;
        onSessionUpdate?.({
          ...session,
          completedParts: { ...session.completedParts },
          failedPartNumbers: [...failedPartNumbers],
        });
        emitProgress("Uploading your video...");
        return;
      } catch (err) {
        inFlightLoaded.set(part.partNumber, 0);
        if (
          signal?.aborted ||
          (err instanceof PartUploadError && err.kind === "aborted")
        ) {
          retryingParts.delete(part.partNumber);
          return;
        }
        failureCount += 1;
        if (failureCount >= degradeAfterFailures && currentConcurrency > degradedConcurrency) {
          currentConcurrency = Math.max(1, degradedConcurrency);
        }

        const info = classifyRetryable(err);
        if (!isOnline()) {
          pausedForOffline = true;
          lastErrorMessage = "Internet connection lost while uploading";
        } else {
          lastErrorMessage = `Part ${part.partNumber}: ${info.message}`;
        }

        if (!info.retryable || retriesUsed >= maxRetriesPerPart) {
          retryingParts.delete(part.partNumber);
          failedPartNumbers.push(part.partNumber);
          return;
        }

        // If the browser went offline, wait briefly for connectivity to return before
        // burning retry attempts against a disconnected network.
        if (!isOnline()) {
          retryingParts.add(part.partNumber);
          emitProgress(
            `Offline on part ${part.partNumber} (attempt ${attemptNum}/${totalAttemptsPerPart}) — waiting for internet...`,
          );
          releaseOnce();
          const backOnline = await waitForOnline(30_000);
          if (!backOnline && !isOnline()) {
            retryingParts.delete(part.partNumber);
            pausedForOffline = true;
            lastErrorMessage = "Internet connection lost while uploading";
            failedPartNumbers.push(part.partNumber);
            return;
          }
          pausedForOffline = false;
        }

        const shouldRefresh = info.isExpired || retriesUsed >= 1;
        if (shouldRefresh) {
          try {
            await maybeRefreshUrl(part, true);
          } catch (refreshErr) {
            lastErrorMessage =
              refreshErr instanceof Error
                ? `Part ${part.partNumber}: ${refreshErr.message}`
                : `Part ${part.partNumber}: Failed to refresh upload link`;
          }
        }

        const jitterMs = Math.round(Math.random() * Math.min(500, baseRetryDelayMs * 0.25));
        const delayMs = Math.min(15_000, baseRetryDelayMs * 2 ** retriesUsed) + jitterMs;
        retriesUsed += 1;
        retryingParts.add(part.partNumber);
        emitProgress(
          `Retrying part ${part.partNumber}/${totalParts} (attempt ${retriesUsed + 1}/${totalAttemptsPerPart})...`,
        );
        releaseOnce();
        await sleep(delayMs);
      } finally {
        releaseOnce();
      }
    }
  };

  // Periodically refresh ETA so stall detection ("Connection slow or paused")
  // still fires even when progress events stop arriving altogether.
  const tickTimer = setInterval(() => {
    emitProgress();
  }, 1000);

  try {
    // Bounded worker pool: only `maxConcurrency` parts are sliced and in flight
    // at a time (never eagerly allocating hundreds of Blob slices for a 10 GiB file),
    // while `acquireAttemptSlot()` still honors dynamic degradation to 1 stream.
    let nextQueuePos = 0;
    const workerCount = Math.max(1, Math.min(maxConcurrency, pendingIndices.length));
    const runWorker = async () => {
      while (!signal?.aborted) {
        const qIdx = nextQueuePos;
        if (qIdx >= pendingIndices.length) return;
        nextQueuePos += 1;
        await uploadSinglePart(pendingIndices[qIdx]!);
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  } finally {
    clearInterval(tickTimer);
  }

  failedPartNumbers.sort((a, b) => a - b);
  session.failedPartNumbers = failedPartNumbers;
  onSessionUpdate?.({
    ...session,
    completedParts: { ...session.completedParts },
    failedPartNumbers: [...failedPartNumbers],
  });

  const wasAborted = Boolean(signal?.aborted);
  return {
    completedAll: !wasAborted && failedPartNumbers.length === 0 && getUploadedPartsCount() === totalParts,
    aborted: wasAborted,
    uploadedParts: getUploadedPartsCount(),
    totalParts,
    failedPartNumbers,
    lastErrorMessage,
    pausedForOffline: !wasAborted && pausedForOffline && failedPartNumbers.length > 0,
    session,
  };
}

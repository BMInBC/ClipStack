import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  type CompletedPart,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListMultipartUploadsCommand,
  ListPartsCommand,
  PutBucketCorsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createReadStream, createWriteStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";

export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

export function getS3ConfigFromEnv(): S3Config {
  return {
    endpoint: process.env.S3_ENDPOINT || "http://localhost:9000",
    region: process.env.S3_REGION || "us-east-1",
    bucket: process.env.S3_BUCKET || "clipstack-media",
    accessKeyId: process.env.S3_ACCESS_KEY_ID || "clipstackadmin",
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || "clipstacksecret123",
    forcePathStyle: (process.env.S3_FORCE_PATH_STYLE ?? "true") !== "false",
  };
}

let cachedClient: S3Client | null = null;
let cachedBucket: string | null = null;

export function getS3Client(): S3Client {
  if (!cachedClient) {
    const cfg = getS3ConfigFromEnv();
    cachedBucket = cfg.bucket;
    cachedClient = new S3Client({
      endpoint: cfg.endpoint,
      region: cfg.region,
      forcePathStyle: cfg.forcePathStyle,
      maxAttempts: 4,
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      credentials: {
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
      },
    });
  }
  return cachedClient;
}

export function getS3Bucket(): string {
  if (!cachedBucket) {
    cachedBucket = getS3ConfigFromEnv().bucket;
  }
  return cachedBucket;
}

let bucketChecked = false;

type S3Send = (
  command: unknown,
  options?: { abortSignal?: AbortSignal },
) => Promise<unknown>;

function makeTimeoutError(message: string): Error {
  const err = new Error(message);
  (err as { code?: string }).code = "ETIMEDOUT";
  return err;
}

async function sendWithTimeout<T>(
  client: S3Client,
  command: unknown,
  timeoutMs = 60_000,
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const send = client.send.bind(client) as unknown as S3Send;
    const result = await send(command, { abortSignal: controller.signal });
    return result as T;
  } catch (err) {
    if (timedOut) {
      throw makeTimeoutError(
        `Storage request timed out after ${Math.round(timeoutMs / 1000)}s`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function ensureBucketCors(client: S3Client, bucket: string): Promise<void> {
  try {
    await sendWithTimeout(
      client,
      new PutBucketCorsCommand({
        Bucket: bucket,
        CORSConfiguration: {
          CORSRules: [
            {
              AllowedHeaders: ["*"],
              AllowedMethods: ["GET", "PUT", "POST", "HEAD"],
              AllowedOrigins: ["*"],
              ExposeHeaders: ["ETag"],
              MaxAgeSeconds: 3600,
            },
          ],
        },
      }),
      20_000,
    );
  } catch {
    // Some S3-compatible providers configure CORS externally (e.g., R2 dashboard or RustFS env vars)
  }
}

export async function ensureBucketExists(): Promise<void> {
  if (bucketChecked) return;
  const client = getS3Client();
  const bucket = getS3Bucket();
  try {
    await sendWithTimeout(
      client,
      new HeadBucketCommand({ Bucket: bucket }),
      20_000,
    );
    await ensureBucketCors(client, bucket);
    bucketChecked = true;
  } catch {
    try {
      await sendWithTimeout(
        client,
        new CreateBucketCommand({ Bucket: bucket }),
        20_000,
      );
      await ensureBucketCors(client, bucket);
      bucketChecked = true;
    } catch (err: unknown) {
      const code = (err as { name?: string })?.name;
      if (code === "BucketAlreadyOwnedByYou" || code === "BucketAlreadyExists") {
        await ensureBucketCors(client, bucket);
        bucketChecked = true;
        return;
      }
      throw err;
    }
  }
}

export async function initMultipartUpload(
  key: string,
  contentType: string,
): Promise<string> {
  await ensureBucketExists();
  const client = getS3Client();
  const res = await withS3Retry(() =>
    sendWithTimeout<{ UploadId?: string }>(
      client,
      new CreateMultipartUploadCommand({
        Bucket: getS3Bucket(),
        Key: key,
        ContentType: contentType,
      }),
      60_000,
    ),
  );
  if (!res.UploadId) {
    throw new Error("S3 CreateMultipartUpload did not return an UploadId");
  }
  return res.UploadId;
}

export async function getPresignedUploadPartUrl(
  key: string,
  uploadId: string,
  partNumber: number,
  expiresInSeconds = 3600,
): Promise<string> {
  const client = getS3Client();
  return getSignedUrl(
    client,
    new UploadPartCommand({
      Bucket: getS3Bucket(),
      Key: key,
      UploadId: uploadId,
      PartNumber: partNumber,
    }),
    { expiresIn: expiresInSeconds },
  );
}

export async function completeMultipartUpload(
  key: string,
  uploadId: string,
  parts: CompletedPart[],
): Promise<void> {
  const client = getS3Client();
  const sorted = [...parts].sort(
    (a, b) => (a.PartNumber ?? 0) - (b.PartNumber ?? 0),
  );
  await withS3Retry(() =>
    sendWithTimeout(
      client,
      new CompleteMultipartUploadCommand({
        Bucket: getS3Bucket(),
        Key: key,
        UploadId: uploadId,
        MultipartUpload: { Parts: sorted },
      }),
      120_000,
    ),
  );
}

export async function abortMultipartUpload(
  key: string,
  uploadId: string,
): Promise<void> {
  const client = getS3Client();
  await sendWithTimeout(
    client,
    new AbortMultipartUploadCommand({
      Bucket: getS3Bucket(),
      Key: key,
      UploadId: uploadId,
    }),
    30_000,
  );
}

export interface UploadedMultipartPart {
  partNumber: number;
  etag: string;
  size: number;
}

export async function listMultipartUploadParts(
  key: string,
  uploadId: string,
): Promise<UploadedMultipartPart[]> {
  const client = getS3Client();
  const bucket = getS3Bucket();
  const results: UploadedMultipartPart[] = [];
  let partNumberMarker: string | undefined;

  while (true) {
    const res = await withS3Retry(() =>
      sendWithTimeout<{
        Parts?: Array<{ PartNumber?: number; ETag?: string; Size?: number }>;
        IsTruncated?: boolean;
        NextPartNumberMarker?: string;
      }>(
        client,
        new ListPartsCommand({
          Bucket: bucket,
          Key: key,
          UploadId: uploadId,
          PartNumberMarker: partNumberMarker,
        }),
        30_000,
      ),
    );
    for (const part of res.Parts ?? []) {
      if (typeof part.PartNumber === "number" && part.ETag) {
        results.push({
          partNumber: part.PartNumber,
          etag: part.ETag.trim(),
          size: Number(part.Size ?? 0) || 0,
        });
      }
    }
    if (!res.IsTruncated || !res.NextPartNumberMarker) {
      break;
    }
    partNumberMarker = res.NextPartNumberMarker;
  }

  results.sort((a, b) => a.partNumber - b.partNumber);
  return results;
}

export async function findActiveMultipartUploadId(
  key: string,
): Promise<string | null> {
  const client = getS3Client();
  const bucket = getS3Bucket();
  const res = await withS3Retry(() =>
    sendWithTimeout<{
      Uploads?: Array<{ Key?: string; UploadId?: string; Initiated?: Date }>;
    }>(
      client,
      new ListMultipartUploadsCommand({
        Bucket: bucket,
        Prefix: key,
      }),
      30_000,
    ),
  );
  const matches = (res.Uploads ?? [])
    .filter((u) => u.Key === key && Boolean(u.UploadId))
    .sort(
      (a, b) =>
        (b.Initiated?.getTime() ?? 0) - (a.Initiated?.getTime() ?? 0),
    );
  return matches[0]?.UploadId ?? null;
}

export async function getPresignedGetUrl(
  key: string,
  expiresInSeconds = 1800,
  downloadFilename?: string,
): Promise<string> {
  const client = getS3Client();
  return getSignedUrl(
    client,
    new GetObjectCommand({
      Bucket: getS3Bucket(),
      Key: key,
      ...(downloadFilename
        ? {
            ResponseContentDisposition: `attachment; filename="${downloadFilename.replace(/"/g, "")}"`,
          }
        : {}),
    }),
    { expiresIn: expiresInSeconds },
  );
}

function isTransientNetworkError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as {
    code?: string;
    name?: string;
    message?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const code = (e.code || e.name || "").toUpperCase();
  const msg = (e.message || "").toUpperCase();
  if (
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "EPIPE" ||
    code === "ECONNABORTED" ||
    code === "ECONNREFUSED" ||
    code === "EAI_AGAIN" ||
    code === "ENOTFOUND" ||
    code === "TIMEOUTERROR" ||
    code === "NETWORKINGERROR"
  ) {
    return true;
  }
  if (
    msg.includes("ECONNRESET") ||
    msg.includes("ECONNREFUSED") ||
    msg.includes("SOCKET HANG UP") ||
    msg.includes("ETIMEDOUT") ||
    msg.includes("EAI_AGAIN") ||
    msg.includes("ENOTFOUND") ||
    msg.includes("PREMATURE CLOSE") ||
    msg.includes("ABORTED")
  ) {
    return true;
  }
  const status = e.$metadata?.httpStatusCode;
  return typeof status === "number" && (status >= 500 || status === 429);
}

async function withS3Retry<T>(
  operation: () => Promise<T>,
  retries = 5,
  baseDelayMs = 1000,
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (err) {
      attempt += 1;
      if (attempt >= retries || !isTransientNetworkError(err)) {
        throw err;
      }
      const expDelay = Math.min(15_000, baseDelayMs * 2 ** (attempt - 1));
      const jitter = Math.floor(Math.random() * Math.min(500, expDelay * 0.25));
      const delay = expDelay + jitter;
      console.warn(
        `[storage] Transient S3 error (${err instanceof Error ? err.message : String(err)}); retrying attempt ${attempt + 1}/${retries} in ${delay}ms...`,
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

export async function downloadObjectToFile(
  key: string,
  destinationPath: string,
  onProgress?: (loadedBytes: number, totalBytes: number) => void,
): Promise<void> {
  const stallTimeoutMs = Number(
    process.env.S3_STREAM_STALL_TIMEOUT_MS || 60_000,
  );
  const overallTimeoutMs = Number(
    process.env.S3_DOWNLOAD_TIMEOUT_MS || 30 * 60 * 1000,
  );
  await withS3Retry(async () => {
    const client = getS3Client();
    const controller = new AbortController();
    let abortError: Error | null = null;
    const abortWith = (reason: string) => {
      if (abortError) return;
      abortError = makeTimeoutError(reason);
      controller.abort();
    };

    const startedAt = Date.now();
    const headerTimer = setTimeout(
      () => abortWith("Storage download timed out waiting for response (ETIMEDOUT)"),
      stallTimeoutMs,
    );

    let res: { Body?: unknown; ContentLength?: number };
    try {
      const send = client.send.bind(client) as unknown as S3Send;
      res = (await send(
        new GetObjectCommand({
          Bucket: getS3Bucket(),
          Key: key,
        }),
        { abortSignal: controller.signal },
      )) as { Body?: unknown; ContentLength?: number };
    } catch (err) {
      if (abortError) throw abortError;
      throw err;
    } finally {
      clearTimeout(headerTimer);
    }

    if (!res.Body) {
      throw new Error(`Empty S3 response body for key: ${key}`);
    }
    const body = res.Body as Readable;
    const totalBytes = Number(res.ContentLength ?? 0);
    // Allow up to 2 hours for actively streaming multi-GB (up to 10 GiB) files;
    // stalled connections still abort after `stallTimeoutMs` (60s) of zero bytes.
    const effectiveOverallTimeoutMs =
      totalBytes >= 4 * 1024 * 1024 * 1024
        ? Math.max(overallTimeoutMs, 2 * 60 * 60 * 1000)
        : overallTimeoutMs;
    let lastActivity = Date.now();

    const onData = (chunk: Buffer) => {
      lastActivity = Date.now();
      if (onProgress && totalBytes > 0) {
        loadedBytes += chunk.length;
        onProgress(loadedBytes, totalBytes);
      }
    };
    let loadedBytes = 0;
    body.on("data", onData);

    const watchdog = setInterval(() => {
      const now = Date.now();
      if (now - lastActivity > stallTimeoutMs) {
        const err = makeTimeoutError(
          `Storage download stalled for ${Math.round(stallTimeoutMs / 1000)}s (ETIMEDOUT)`,
        );
        abortError = abortError ?? err;
        body.destroy(err);
        controller.abort();
      } else if (now - startedAt > effectiveOverallTimeoutMs) {
        const err = makeTimeoutError(
          `Storage download timed out after ${Math.round(effectiveOverallTimeoutMs / 1000)}s (ETIMEDOUT)`,
        );
        abortError = abortError ?? err;
        body.destroy(err);
        controller.abort();
      }
    }, Math.min(5000, Math.max(1000, Math.floor(stallTimeoutMs / 4))));

    try {
      await pipeline(body, createWriteStream(destinationPath));
    } catch (err) {
      if (abortError) throw abortError;
      throw err;
    } finally {
      clearInterval(watchdog);
      body.off("data", onData);
    }
  });
}

const MULTIPART_UPLOAD_THRESHOLD_BYTES = 12 * 1024 * 1024;

export async function uploadFileToS3(
  key: string,
  filePath: string,
  contentType: string,
  onProgress?: (loadedBytes: number, totalBytes: number) => void,
): Promise<void> {
  await ensureBucketExists();
  const info = await stat(filePath);
  if (!info.isFile() || info.size <= 0) {
    throw new Error("Cannot upload empty file to storage");
  }
  if (info.size > MULTIPART_UPLOAD_THRESHOLD_BYTES) {
    await uploadFileMultipartToS3(
      key,
      filePath,
      contentType,
      6 * 1024 * 1024,
      onProgress,
    );
    return;
  }
  await withS3Retry(async () => {
    const client = getS3Client();
    await sendWithTimeout(
      client,
      new PutObjectCommand({
        Bucket: getS3Bucket(),
        Key: key,
        Body: createReadStream(filePath),
        ContentType: contentType,
      }),
      120_000,
    );
  });
  onProgress?.(info.size, info.size);
}

/**
 * Streams a local file into S3/R2 using parallel multipart chunks with live
 * progress reporting and per-part timeouts (defaults to 6 MiB chunks, 4 in flight).
 */
export async function uploadFileMultipartToS3(
  key: string,
  filePath: string,
  contentType: string,
  partSizeBytes = 5 * 1024 * 1024,
  onProgress?: (loadedBytes: number, totalBytes: number) => void,
): Promise<void> {
  const fileInfo = await stat(filePath);
  if (!fileInfo.isFile() || fileInfo.size <= 0) {
    throw new Error("Cannot upload empty file to storage");
  }

  const chunkSize = Math.max(5 * 1024 * 1024, partSizeBytes);
  const partPlan: Array<{ partNumber: number; offset: number; length: number }> = [];
  for (let offset = 0, partNumber = 1; offset < fileInfo.size; offset += chunkSize, partNumber += 1) {
    partPlan.push({
      partNumber,
      offset,
      length: Math.min(chunkSize, fileInfo.size - offset),
    });
  }

  const uploadId = await initMultipartUpload(key, contentType);
  const client = getS3Client();
  const bucket = getS3Bucket();
  const completedParts: CompletedPart[] = [];
  const handle = await open(filePath, "r");

  try {
    let nextIdx = 0;
    let uploadedBytes = 0;
    const configuredConcurrency = Math.max(
      1,
      Math.min(
        4,
        Number.parseInt(process.env.S3_UPLOAD_CONCURRENCY || "2", 10) || 2,
      ),
    );
    const concurrency = Math.min(configuredConcurrency, partPlan.length);

    const runWorker = async () => {
      while (nextIdx < partPlan.length) {
        const plan = partPlan[nextIdx]!;
        nextIdx += 1;

        const buffer = Buffer.allocUnsafe(plan.length);
        let bytesReadTotal = 0;
        while (bytesReadTotal < plan.length) {
          const res = await handle.read(
            buffer,
            bytesReadTotal,
            plan.length - bytesReadTotal,
            plan.offset + bytesReadTotal,
          );
          if (res.bytesRead === 0) break;
          bytesReadTotal += res.bytesRead;
        }
        if (bytesReadTotal === 0) continue;

        const payload =
          bytesReadTotal === plan.length
            ? buffer
            : buffer.subarray(0, bytesReadTotal);

        const uploaded = await withS3Retry(
          () =>
            sendWithTimeout<{ ETag?: string }>(
              client,
              new UploadPartCommand({
                Bucket: bucket,
                Key: key,
                UploadId: uploadId,
                PartNumber: plan.partNumber,
                Body: payload,
              }),
              180_000,
            ),
          5,
          1000,
        );

        if (!uploaded.ETag) {
          throw new Error(`Missing ETag for multipart part ${plan.partNumber}`);
        }

        completedParts.push({
          PartNumber: plan.partNumber,
          ETag: uploaded.ETag,
        });
        uploadedBytes += bytesReadTotal;
        onProgress?.(uploadedBytes, fileInfo.size);
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
    completedParts.sort((a, b) => (a.PartNumber ?? 0) - (b.PartNumber ?? 0));
    await completeMultipartUpload(key, uploadId, completedParts);
  } catch (err) {
    await abortMultipartUpload(key, uploadId).catch(() => {});
    throw err;
  } finally {
    await handle.close();
  }
}

export async function uploadBufferToS3(
  key: string,
  body: Buffer | string,
  contentType: string,
): Promise<void> {
  await ensureBucketExists();
  const client = getS3Client();
  await withS3Retry(() =>
    sendWithTimeout(
      client,
      new PutObjectCommand({
        Bucket: getS3Bucket(),
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
      5 * 60 * 1000,
    ),
  );
}

export function isS3NotFoundError(err: unknown): boolean {
  const code =
    (err as { name?: string; Code?: string })?.name ??
    (err as { Code?: string })?.Code;
  const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata
    ?.httpStatusCode;
  return code === "NoSuchKey" || code === "NotFound" || status === 404;
}

export async function putJsonToS3(
  key: string,
  value: unknown,
): Promise<void> {
  const payload = JSON.stringify(value);
  await uploadBufferToS3(key, payload, "application/json; charset=utf-8");
}

export async function getJsonFromS3<T = unknown>(
  key: string | null | undefined,
): Promise<T | null> {
  const trimmed = typeof key === "string" ? key.trim() : "";
  if (!trimmed) return null;
  const client = getS3Client();
  try {
    const res = await withS3Retry(() =>
      sendWithTimeout<{ Body?: { transformToString?: (enc?: string) => Promise<string> } | Readable }>(
        client,
        new GetObjectCommand({
          Bucket: getS3Bucket(),
          Key: trimmed,
        }),
        60_000,
      ),
    );
    if (!res.Body) return null;
    if (
      "transformToString" in res.Body &&
      typeof res.Body.transformToString === "function"
    ) {
      const text = await res.Body.transformToString("utf-8");
      return JSON.parse(text) as T;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of res.Body as Readable) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf-8")) as T;
  } catch (err) {
    if (isS3NotFoundError(err)) return null;
    throw err;
  }
}

export function transcriptBlobKey(projectId: string): string {
  return `json/transcripts/${projectId}/transcript.json`;
}

export function faceTrackBlobKey(projectId: string): string {
  return `json/projects/${projectId}/face_track.json`;
}

export function editTimelineBlobKey(projectId: string): string {
  return `json/projects/${projectId}/edit_timeline.json`;
}

export async function deleteObjectFromS3(key: string): Promise<boolean> {
  const trimmed = key.trim();
  if (!trimmed) return false;
  const client = getS3Client();
  try {
    await withS3Retry(() =>
      sendWithTimeout(
        client,
        new DeleteObjectCommand({
          Bucket: getS3Bucket(),
          Key: trimmed,
        }),
        30_000,
      ),
    );
    return true;
  } catch (err: unknown) {
    if (isS3NotFoundError(err)) {
      return false;
    }
    throw err;
  }
}

export async function deleteObjectsFromS3(
  keys: Array<string | null | undefined>,
): Promise<number> {
  const uniqueKeys = Array.from(
    new Set(
      keys
        .map((k) => (typeof k === "string" ? k.trim() : ""))
        .filter((k) => k.length > 0),
    ),
  );
  let deleted = 0;
  for (const key of uniqueKeys) {
    const removed = await deleteObjectFromS3(key);
    if (removed) deleted += 1;
  }
  return deleted;
}

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  type CompletedPart,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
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

async function ensureBucketCors(client: S3Client, bucket: string): Promise<void> {
  try {
    await client.send(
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
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
    await ensureBucketCors(client, bucket);
    bucketChecked = true;
  } catch {
    try {
      await client.send(new CreateBucketCommand({ Bucket: bucket }));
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
  const res = await client.send(
    new CreateMultipartUploadCommand({
      Bucket: getS3Bucket(),
      Key: key,
      ContentType: contentType,
    }),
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
  await client.send(
    new CompleteMultipartUploadCommand({
      Bucket: getS3Bucket(),
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: sorted },
    }),
  );
}

export async function abortMultipartUpload(
  key: string,
  uploadId: string,
): Promise<void> {
  const client = getS3Client();
  await client.send(
    new AbortMultipartUploadCommand({
      Bucket: getS3Bucket(),
      Key: key,
      UploadId: uploadId,
    }),
  );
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
    code === "EAI_AGAIN" ||
    code === "ENOTFOUND" ||
    code === "TIMEOUTERROR" ||
    code === "NETWORKINGERROR"
  ) {
    return true;
  }
  if (
    msg.includes("ECONNRESET") ||
    msg.includes("SOCKET HANG UP") ||
    msg.includes("ETIMEDOUT") ||
    msg.includes("PREMATURE CLOSE")
  ) {
    return true;
  }
  const status = e.$metadata?.httpStatusCode;
  return typeof status === "number" && (status >= 500 || status === 429);
}

async function withS3Retry<T>(
  operation: () => Promise<T>,
  retries = 4,
  baseDelayMs = 1200,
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
      const delay = baseDelayMs * attempt;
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
  await withS3Retry(async () => {
    const client = getS3Client();
    const res = await client.send(
      new GetObjectCommand({
        Bucket: getS3Bucket(),
        Key: key,
      }),
    );
    if (!res.Body) {
      throw new Error(`Empty S3 response body for key: ${key}`);
    }
    const body = res.Body as Readable;
    const totalBytes = Number(res.ContentLength ?? 0);
    if (onProgress && totalBytes > 0) {
      let loaded = 0;
      body.on("data", (chunk: Buffer) => {
        loaded += chunk.length;
        onProgress(loaded, totalBytes);
      });
    }
    await pipeline(body, createWriteStream(destinationPath));
  });
}

export async function uploadFileToS3(
  key: string,
  filePath: string,
  contentType: string,
): Promise<void> {
  await ensureBucketExists();
  await withS3Retry(async () => {
    const client = getS3Client();
    await client.send(
      new PutObjectCommand({
        Bucket: getS3Bucket(),
        Key: key,
        Body: createReadStream(filePath),
        ContentType: contentType,
      }),
    );
  });
}

/**
 * Streams a local file into S3/R2 using the same multipart chunk flow used by
 * direct browser uploads (defaults to 10 MiB chunks).
 */
export async function uploadFileMultipartToS3(
  key: string,
  filePath: string,
  contentType: string,
  partSizeBytes = 10 * 1024 * 1024,
): Promise<void> {
  const fileInfo = await stat(filePath);
  if (!fileInfo.isFile() || fileInfo.size <= 0) {
    throw new Error("Cannot upload empty file to storage");
  }

  const chunkSize = Math.max(5 * 1024 * 1024, partSizeBytes);
  const uploadId = await initMultipartUpload(key, contentType);
  const client = getS3Client();
  const bucket = getS3Bucket();
  const completedParts: CompletedPart[] = [];
  const handle = await open(filePath, "r");

  try {
    let offset = 0;
    let partNumber = 1;

    while (offset < fileInfo.size) {
      const length = Math.min(chunkSize, fileInfo.size - offset);
      const buffer = Buffer.allocUnsafe(length);
      let bytesReadTotal = 0;
      while (bytesReadTotal < length) {
        const res = await handle.read(
          buffer,
          bytesReadTotal,
          length - bytesReadTotal,
          offset + bytesReadTotal,
        );
        if (res.bytesRead === 0) break;
        bytesReadTotal += res.bytesRead;
      }
      if (bytesReadTotal === 0) break;
      const payload =
        bytesReadTotal === length ? buffer : buffer.subarray(0, bytesReadTotal);

      const uploaded = await client.send(
        new UploadPartCommand({
          Bucket: bucket,
          Key: key,
          UploadId: uploadId,
          PartNumber: partNumber,
          Body: payload,
        }),
      );

      if (!uploaded.ETag) {
        throw new Error(`Missing ETag for multipart part ${partNumber}`);
      }

      completedParts.push({
        PartNumber: partNumber,
        ETag: uploaded.ETag,
      });
      offset += bytesReadTotal;
      partNumber += 1;
    }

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
  await client.send(
    new PutObjectCommand({
      Bucket: getS3Bucket(),
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  );
}

export async function deleteObjectFromS3(key: string): Promise<boolean> {
  const trimmed = key.trim();
  if (!trimmed) return false;
  const client = getS3Client();
  try {
    await client.send(
      new DeleteObjectCommand({
        Bucket: getS3Bucket(),
        Key: trimmed,
      }),
    );
    return true;
  } catch (err: unknown) {
    const code = (err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } })?.name
      ?? (err as { Code?: string })?.Code;
    const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
    if (code === "NoSuchKey" || code === "NotFound" || status === 404) {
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

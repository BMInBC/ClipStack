import {
  findActiveMultipartUploadId,
  listMultipartUploadParts,
  type UploadedMultipartPart,
} from "@clipstack/shared/storage";
import { chooseUploadPartSizeBytes } from "./multipart-upload";

export { chooseUploadPartSizeBytes };

export function inferUploadPartSizeBytes(params: {
  storedPartSize?: unknown;
  requestedPartSize?: number;
  uploadedParts: Array<{ partNumber: number; size: number }>;
  totalSizeBytes: number;
}): number {
  if (
    typeof params.storedPartSize === "number" &&
    Number.isFinite(params.storedPartSize) &&
    params.storedPartSize >= 5 * 1024 * 1024
  ) {
    return params.storedPartSize;
  }
  if (
    typeof params.requestedPartSize === "number" &&
    Number.isFinite(params.requestedPartSize) &&
    params.requestedPartSize >= 5 * 1024 * 1024
  ) {
    return params.requestedPartSize;
  }
  const sorted = [...params.uploadedParts].sort(
    (a, b) => a.partNumber - b.partNumber,
  );
  const fullPart = sorted.find(
    (p) => p.size >= 5 * 1024 * 1024 && p.size % (1024 * 1024) === 0,
  );
  if (fullPart) return fullPart.size;
  return chooseUploadPartSizeBytes(params.totalSizeBytes);
}

export interface R2MultipartUploadState {
  active: boolean;
  expired: boolean;
  uploadId: string | null;
  partSize: number | null;
  totalParts: number | null;
  uploadedPartsCount: number;
  uploadedBytes: number;
  percent: number | null;
  completedParts: Record<number, string>;
  rawParts: UploadedMultipartPart[];
}

function isNoSuchUploadError(err: unknown): boolean {
  const e = err as { name?: string; Code?: string; message?: string } | null;
  const code = e?.name ?? e?.Code ?? "";
  return (
    code === "NoSuchUpload" ||
    (typeof e?.message === "string" && /NoSuchUpload/i.test(e.message))
  );
}

/**
 * Inspects R2 for an active multipart upload for `sourceKey`.
 * Tries `storedUploadId` first; if it is missing, expired (`NoSuchUpload`), or
 * has 0 uploaded parts, falls back to `findActiveMultipartUploadId(sourceKey)`
 * so mismatched Firestore `upload_id` values still resume cleanly from stored chunks.
 */
export async function resolveR2MultipartUploadState(params: {
  sourceKey: string;
  storedUploadId?: string | null;
  requestedUploadId?: string | null;
  fileSizeBytes?: number | null;
  storedPartSize?: number | null;
  requestedPartSize?: number | null;
}): Promise<R2MultipartUploadState> {
  const {
    sourceKey,
    storedUploadId,
    requestedUploadId,
    fileSizeBytes,
    storedPartSize,
    requestedPartSize,
  } = params;

  const candidateIds: string[] = [];
  const pushUnique = (id: string | null | undefined) => {
    const trimmed = typeof id === "string" ? id.trim() : "";
    if (trimmed && !candidateIds.includes(trimmed)) {
      candidateIds.push(trimmed);
    }
  };
  pushUnique(storedUploadId);
  pushUnique(requestedUploadId);

  let activeUploadId: string | null = null;
  let activeParts: UploadedMultipartPart[] = [];

  for (const cid of candidateIds) {
    try {
      const parts = await listMultipartUploadParts(sourceKey, cid);
      if (activeUploadId === null || parts.length > activeParts.length) {
        activeUploadId = cid;
        activeParts = parts;
      }
      if (parts.length > 0) {
        break;
      }
    } catch (err) {
      if (!isNoSuchUploadError(err)) {
        throw err;
      }
    }
  }

  // If stored/requested uploadId was missing, expired, or had 0 parts, check R2's
  // active multipart uploads list for this key in case another UploadId holds the parts.
  if (activeUploadId === null || activeParts.length === 0) {
    const discoveredId = await findActiveMultipartUploadId(sourceKey);
    if (discoveredId && !candidateIds.includes(discoveredId)) {
      try {
        const discoveredParts = await listMultipartUploadParts(
          sourceKey,
          discoveredId,
        );
        if (
          activeUploadId === null ||
          discoveredParts.length > activeParts.length
        ) {
          activeUploadId = discoveredId;
          activeParts = discoveredParts;
        }
      } catch (err) {
        if (!isNoSuchUploadError(err)) {
          throw err;
        }
      }
    }
  }

  if (!activeUploadId) {
    return {
      active: false,
      expired: true,
      uploadId: null,
      partSize:
        typeof storedPartSize === "number" && storedPartSize > 0
          ? storedPartSize
          : null,
      totalParts:
        typeof fileSizeBytes === "number" &&
        fileSizeBytes > 0 &&
        typeof storedPartSize === "number" &&
        storedPartSize > 0
          ? Math.max(1, Math.ceil(fileSizeBytes / storedPartSize))
          : null,
      uploadedPartsCount: 0,
      uploadedBytes: 0,
      percent: 0,
      completedParts: {},
      rawParts: [],
    };
  }

  const validFileSize =
    typeof fileSizeBytes === "number" &&
    Number.isFinite(fileSizeBytes) &&
    fileSizeBytes > 0
      ? fileSizeBytes
      : null;

  const partSize = validFileSize
    ? inferUploadPartSizeBytes({
        storedPartSize,
        requestedPartSize: requestedPartSize ?? undefined,
        uploadedParts: activeParts,
        totalSizeBytes: validFileSize,
      })
    : typeof storedPartSize === "number" && storedPartSize > 0
      ? storedPartSize
      : null;

  const totalParts =
    validFileSize && partSize
      ? Math.max(1, Math.ceil(validFileSize / partSize))
      : null;

  const completedParts: Record<number, string> = {};
  let uploadedBytes = 0;
  for (const part of activeParts) {
    if (validFileSize && partSize && totalParts) {
      const expectedStart = (part.partNumber - 1) * partSize;
      const expectedSize = Math.min(
        partSize,
        Math.max(0, validFileSize - expectedStart),
      );
      if (
        part.partNumber >= 1 &&
        part.partNumber <= totalParts &&
        part.size === expectedSize
      ) {
        completedParts[part.partNumber] = part.etag;
        uploadedBytes += part.size;
      }
    } else {
      completedParts[part.partNumber] = part.etag;
      uploadedBytes += part.size;
    }
  }

  const uploadedPartsCount = Object.keys(completedParts).length;
  const percent = validFileSize
    ? Math.min(99, Math.max(0, Math.round((uploadedBytes / validFileSize) * 100)))
    : null;

  return {
    active: true,
    expired: false,
    uploadId: activeUploadId,
    partSize,
    totalParts,
    uploadedPartsCount,
    uploadedBytes,
    percent,
    completedParts,
    rawParts: activeParts,
  };
}

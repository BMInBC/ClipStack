import type { ImportSourceKind } from "./types.js";

export const RIGHTS_CONFIRMATION_VERSION = "2026-12-v1";
export const RIGHTS_CONFIRMATION_TEXT =
  "I own this video or have permission to use it.";
export const DEFAULT_RIGHTS_REPORT_EMAIL = "rights@clipstack.app";

export const DEFAULT_BLOCKED_IMPORT_DOMAINS = [
  "youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "youtube-nocookie.com",
] as const;

export const DEFAULT_ALLOWED_SHARE_DOMAINS = [
  "drive.google.com",
  "drive.usercontent.google.com",
  "docs.google.com",
  "dropbox.com",
  "www.dropbox.com",
  "dl.dropboxusercontent.com",
] as const;

function readEnvString(key: string): string | undefined {
  if (typeof process === "undefined" || !process.env) return undefined;
  const val = process.env[key];
  return typeof val === "string" && val.trim().length > 0
    ? val.trim()
    : undefined;
}

function readEnvPositiveInt(key: string, fallback: number): number {
  const raw = readEnvString(key);
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function readEnvDomainList(key: string): string[] {
  const raw = readEnvString(key);
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase().replace(/^\./, ""))
    .filter(Boolean);
}

/**
 * Legacy YouTube importer is preserved in the repo for auditability but
 * strictly disabled by default behind FEATURE_LEGACY_YOUTUBE_IMPORT=true.
 */
export function isLegacyYoutubeImportEnabled(): boolean {
  return readEnvString("FEATURE_LEGACY_YOUTUBE_IMPORT")?.toLowerCase() === "true";
}

export interface ImportRuntimeConfig {
  allowedShareDomains: string[];
  blockedDomains: string[];
  maxRedirects: number;
  connectTimeoutMs: number;
  readTimeoutMs: number;
  totalTimeoutMs: number;
  rateLimitPerHour: number;
  rateLimitPerDay: number;
  repeatInfringerThreshold: number;
  rightsReportEmail: string;
}

export function getImportConfig(): ImportRuntimeConfig {
  const allowedExtra = readEnvDomainList("ALLOWED_IMPORT_DOMAINS");
  const blockedExtra = readEnvDomainList("BLOCKED_IMPORT_DOMAINS");

  return {
    allowedShareDomains: Array.from(
      new Set([...DEFAULT_ALLOWED_SHARE_DOMAINS, ...allowedExtra]),
    ),
    blockedDomains: Array.from(
      new Set([...DEFAULT_BLOCKED_IMPORT_DOMAINS, ...blockedExtra]),
    ),
    maxRedirects: 3,
    connectTimeoutMs: readEnvPositiveInt("LINK_IMPORT_CONNECT_TIMEOUT_MS", 15000),
    readTimeoutMs: readEnvPositiveInt("LINK_IMPORT_READ_TIMEOUT_MS", 30000),
    totalTimeoutMs: readEnvPositiveInt("LINK_IMPORT_TOTAL_TIMEOUT_MS", 600000),
    rateLimitPerHour: readEnvPositiveInt("LINK_IMPORT_RATE_LIMIT_PER_HOUR", 10),
    rateLimitPerDay: readEnvPositiveInt("LINK_IMPORT_RATE_LIMIT_PER_DAY", 30),
    repeatInfringerThreshold: readEnvPositiveInt("REPEAT_INFRINGER_THRESHOLD", 2),
    rightsReportEmail:
      readEnvString("NEXT_PUBLIC_RIGHTS_REPORT_EMAIL") ||
      readEnvString("RIGHTS_REPORT_EMAIL") ||
      DEFAULT_RIGHTS_REPORT_EMAIL,
  };
}

export function normalizeHostname(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
}

export function matchesDomainList(
  hostname: string,
  domains: readonly string[],
): boolean {
  const host = normalizeHostname(hostname);
  if (!host) return false;
  return domains.some((rawDomain) => {
    const domain = normalizeHostname(rawDomain);
    if (!domain) return false;
    return host === domain || host.endsWith(`.${domain}`);
  });
}

export function isYouTubeDomain(hostname: string): boolean {
  return matchesDomainList(hostname, DEFAULT_BLOCKED_IMPORT_DOMAINS);
}

export function shouldFlagRepeatInfringer(
  validInfringementCount: number,
  threshold = getImportConfig().repeatInfringerThreshold,
): boolean {
  const safeCount = Number.isFinite(validInfringementCount)
    ? validInfringementCount
    : 0;
  const safeThreshold =
    Number.isFinite(threshold) && threshold > 0 ? threshold : 2;
  return safeCount >= safeThreshold;
}

const GOOGLE_DRIVE_HOSTS = [
  "drive.google.com",
  "drive.usercontent.google.com",
  "docs.google.com",
] as const;

const DROPBOX_HOSTS = [
  "dropbox.com",
  "www.dropbox.com",
  "dl.dropboxusercontent.com",
] as const;

export type ImportUrlClassificationResult =
  | {
      ok: true;
      sourceKind: ImportSourceKind;
      fetchUrl: string;
      displayUrl: string;
      hostname: string;
    }
  | {
      ok: false;
      code:
        | "INVALID_URL"
        | "UNSUPPORTED_PROTOCOL"
        | "BLOCKED_SOURCE"
        | "INVALID_SHARE_LINK";
      isYouTube: boolean;
      reason: string;
    };

function extractGoogleDriveFileId(parsed: URL): string | null {
  const pathMatch = parsed.pathname.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
  if (pathMatch?.[1]) return pathMatch[1];

  const queryId = parsed.searchParams.get("id")?.trim();
  if (queryId && /^[a-zA-Z0-9_-]+$/.test(queryId)) {
    return queryId;
  }

  return null;
}

export function classifyAndNormalizeImportUrl(
  rawUrl: string,
  options?: {
    blockedDomains?: readonly string[];
    allowedShareDomains?: readonly string[];
  },
): ImportUrlClassificationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return {
      ok: false,
      code: "INVALID_URL",
      isYouTube: false,
      reason: "Please paste a valid video URL.",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      code: "INVALID_URL",
      isYouTube: false,
      reason: "Please enter a valid http:// or https:// URL.",
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      code: "UNSUPPORTED_PROTOCOL",
      isYouTube: false,
      reason: "Only http:// and https:// URLs are supported.",
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      code: "INVALID_URL",
      isYouTube: false,
      reason: "Embedded credentials in URLs are not allowed.",
    };
  }

  const hostname = normalizeHostname(parsed.hostname);
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    return {
      ok: false,
      code: "INVALID_URL",
      isYouTube: false,
      reason: "Local and private hostnames are not allowed.",
    };
  }

  const cfg = getImportConfig();
  const blockedDomains = options?.blockedDomains ?? cfg.blockedDomains;
  const allowedShareDomains =
    options?.allowedShareDomains ?? cfg.allowedShareDomains;
  const isYt = isYouTubeDomain(hostname);

  if (matchesDomainList(hostname, blockedDomains)) {
    return {
      ok: false,
      code: "BLOCKED_SOURCE",
      isYouTube: isYt,
      reason: isYt
        ? "This source is not supported. ClipStack does not download from YouTube links — use the help guide below to download your own YouTube Studio / Google Takeout video file and upload it directly."
        : "This domain is on the blocked import list and is not supported.",
    };
  }

  // Google Drive public single-file links
  if (
    matchesDomainList(hostname, GOOGLE_DRIVE_HOSTS) &&
    matchesDomainList(hostname, allowedShareDomains)
  ) {
    if (/\/drive\/folders\//i.test(parsed.pathname)) {
      return {
        ok: false,
        code: "INVALID_SHARE_LINK",
        isYouTube: false,
        reason:
          "Google Drive folder links are not supported. Share and paste a link to a single video file.",
      };
    }

    const fileId = extractGoogleDriveFileId(parsed);
    if (!fileId) {
      return {
        ok: false,
        code: "INVALID_SHARE_LINK",
        isYouTube: false,
        reason:
          "Could not find a Google Drive file ID. Open the video in Drive, set access to 'Anyone with the link', and paste the file link.",
      };
    }

    return {
      ok: true,
      sourceKind: "google_drive",
      fetchUrl: `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`,
      displayUrl: parsed.toString(),
      hostname,
    };
  }

  // Dropbox public single-file links
  if (
    matchesDomainList(hostname, DROPBOX_HOSTS) &&
    matchesDomainList(hostname, allowedShareDomains)
  ) {
    if (
      parsed.pathname.startsWith("/sh/") ||
      parsed.pathname.startsWith("/scl/fo/")
    ) {
      return {
        ok: false,
        code: "INVALID_SHARE_LINK",
        isYouTube: false,
        reason:
          "Dropbox folder links are not supported. Paste a public share link to a single video file.",
      };
    }

    if (hostname === "dl.dropboxusercontent.com") {
      return {
        ok: true,
        sourceKind: "dropbox",
        fetchUrl: parsed.toString(),
        displayUrl: parsed.toString(),
        hostname,
      };
    }

    if (
      !parsed.pathname.startsWith("/s/") &&
      !parsed.pathname.startsWith("/scl/fi/")
    ) {
      return {
        ok: false,
        code: "INVALID_SHARE_LINK",
        isYouTube: false,
        reason:
          "Please paste a valid Dropbox single-file share URL (/s/... or /scl/fi/...).",
      };
    }

    const normalized = new URL(parsed.toString());
    normalized.searchParams.delete("raw");
    normalized.searchParams.set("dl", "1");

    return {
      ok: true,
      sourceKind: "dropbox",
      fetchUrl: normalized.toString(),
      displayUrl: parsed.toString(),
      hostname,
    };
  }

  // Direct http/https video file URL
  return {
    ok: true,
    sourceKind: "direct_video",
    fetchUrl: parsed.toString(),
    displayUrl: parsed.toString(),
    hostname,
  };
}

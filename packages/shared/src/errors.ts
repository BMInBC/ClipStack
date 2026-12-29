export type UserFacingErrorContext = "processing" | "upload" | "export";

const INTERNAL_HOST_OR_STACK_RE =
  /r2\.cloudflarestorage\.com|amazonaws\.com|redis\.io|upstash\.io|neon\.tech|firestore\.googleapis\.com|firebaseio\.com|securetoken\.googleapis\.com|\n\s+at\s+\S+/i;

const NETWORK_ERROR_RE =
  /\baborted\b|14\s+unavailable|\bunavailable\b|deadline[ _]?exceeded|no connection established|ECONNRESET|ECONNABORTED|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|TIMEOUTERROR|NETWORKINGERROR|socket hang up|premature close|fetch failed|failed to fetch|network(?: error)?|timeout|timed out|terminated|offline|stream isn't writeable|enableofflinequeue|cors request did not succeed|status code:\s*\(null\)|getaddrinfo|connection (?:reset|refused|lost|dropped|closed|error)/i;

const MISSING_FILE_RE = /specified key does not exist|NoSuchKey|key not found/i;

const AI_PAYLOAD_TOO_LARGE_RE =
  /\b413\b|request too large|\btpm\b|tokens per minute/i;

const AI_RATE_LIMIT_RE = /\b429\b|rate[_ ]?limit|quota exceeded/i;

const AI_PARSE_FAILURE_RE =
  /"code":|"too_small"|"too_big"|\bJSON\b|zod|unexpected token/i;

const QUEUE_UNAVAILABLE_RE = /could not queue processing|queue unavailable/i;

/**
 * Returns true when an error message looks like an internal network, DNS,
 * socket, or transport failure (such as `aborted`, `ECONNRESET`, or `ENOTFOUND`).
 */
export function isInternalNetworkError(rawMessage: string | null | undefined): boolean {
  if (!rawMessage) return false;
  return NETWORK_ERROR_RE.test(rawMessage);
}

/**
 * Converts raw technical error messages into calm, accurate user-facing copy
 * without leaking internal hostnames, storage bucket URLs, Node error codes, or
 * stack traces.
 *
 * Important distinction:
 * - `upload` failures happen on the user's browser → storage path, so blaming
 *   their internet connection is accurate.
 * - `processing` / `export` failures happen on our worker infrastructure, so
 *   we describe them as temporary connection issues instead of blaming the user.
 */
export function formatUserFriendlyError(
  rawMessage: string | null | undefined,
  options?: { context?: UserFacingErrorContext },
): string {
  const context = options?.context ?? "processing";
  const raw = (rawMessage ?? "").trim();

  if (!raw) {
    if (context === "upload") {
      return "Upload couldn't finish. Check your internet connection and click Retry to continue.";
    }
    if (context === "export") {
      return "Export couldn't finish. Click Try again to export your clip.";
    }
    return "Processing ran into an unexpected error. Your video is saved — click Try again to restart.";
  }

  if (NETWORK_ERROR_RE.test(raw)) {
    if (context === "upload") {
      return "Your internet connection dropped while uploading. Check your connection and click Retry to continue.";
    }
    if (context === "export") {
      return "Connection problem, please retry";
    }
    return "Connection problem, please retry";
  }

  if (MISSING_FILE_RE.test(raw)) {
    return "We couldn't find the uploaded video file. Please re-upload your video to try again.";
  }

  if (AI_PAYLOAD_TOO_LARGE_RE.test(raw)) {
    return "This section was too large for the AI model's limit. Click Try again — we've adjusted the chunk size so it fits cleanly.";
  }

  if (AI_RATE_LIMIT_RE.test(raw)) {
    return "Our AI service is momentarily busy. Your video is saved — click Try again in a few seconds.";
  }

  if (AI_PARSE_FAILURE_RE.test(raw)) {
    return "We couldn't match clips on the first pass. Click Try again to retry finding clips.";
  }

  if (QUEUE_UNAVAILABLE_RE.test(raw)) {
    return "Processing couldn't start right now. Your video is saved — click Try again in a moment.";
  }

  if (INTERNAL_HOST_OR_STACK_RE.test(raw)) {
    if (context === "upload") {
      return "Upload couldn't finish. Check your internet connection and click Retry to continue.";
    }
    if (context === "export") {
      return "Connection problem, please retry";
    }
    return "Connection problem, please retry";
  }

  // Strip any empty trailing gRPC "Resolution note:" suffix if a message falls through
  const cleaned = raw.replace(/\s*\.?\s*Resolution note:\s*$/i, "").trim();

  // Keep already-friendly product messages (e.g. credit balance, duration limit,
  // rights checks, or preview validation messages).
  return cleaned || "Connection problem, please retry";
}

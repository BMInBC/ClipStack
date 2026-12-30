import {
  cert,
  getApps,
  initializeApp,
  type App,
  type ServiceAccount,
} from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { randomUUID } from "node:crypto";

export const COLLECTIONS = {
  users: "users",
  teams: "teams",
  teamMembers: "team_members",
  teamInvites: "team_invites",
  projects: "projects",
  transcripts: "transcripts",
  clips: "clips",
  creditLedger: "credit_ledger",
  creditUsageCounters: "credit_usage_counters",
  pipelineStageTimings: "pipeline_stage_timings",
  exportEvents: "export_events",
  writtenAssets: "written_assets",
  rightsConfirmations: "rights_confirmations",
  contentReports: "content_reports",
  billingEvents: "billing_events",
  founderMessages: "founder_messages",
  adminAuditLogs: "admin_audit_logs",
} as const;

export function newId(): string {
  return randomUUID();
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function creditCounterKey(
  scope:
    | { kind: "owner"; ownerUserId: string; periodKey: string }
    | { kind: "team"; teamId: string; periodKey: string }
    | { kind: "team_member"; teamId: string; userId: string; periodKey: string }
    | { kind: "user"; userId: string; periodKey: string },
): string {
  if (scope.kind === "owner") {
    return `owner_${scope.ownerUserId}_${scope.periodKey}`;
  }
  if (scope.kind === "team") {
    return `team_${scope.teamId}_${scope.periodKey}`;
  }
  if (scope.kind === "team_member") {
    return `team_member_${scope.teamId}_${scope.userId}_${scope.periodKey}`;
  }
  return `user_${scope.userId}_${scope.periodKey}`;
}

export function normalizeDocId(raw: string): string {
  return raw.replaceAll("/", "_");
}

function parseServiceAccountFromEnv(): ServiceAccount | null {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson) as {
        project_id?: string;
        client_email?: string;
        private_key?: string;
        projectId?: string;
        clientEmail?: string;
        privateKey?: string;
      };
      const projectId = parsed.project_id ?? parsed.projectId;
      const clientEmail = parsed.client_email ?? parsed.clientEmail;
      const privateKey = (parsed.private_key ?? parsed.privateKey)?.replace(
        /\\n/g,
        "\n",
      );
      if (projectId && clientEmail && privateKey) {
        return { projectId, clientEmail, privateKey };
      }
    } catch (err) {
      throw new Error(
        `Invalid FIREBASE_SERVICE_ACCOUNT_JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const projectId =
    process.env.FIREBASE_PROJECT_ID?.trim() ||
    process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID?.trim();
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim();
  const rawKey = process.env.FIREBASE_PRIVATE_KEY;
  const privateKey = rawKey
    ? rawKey.replace(/^["']|["']$/g, "").replace(/\\n/g, "\n")
    : undefined;

  if (projectId && clientEmail && privateKey) {
    return { projectId, clientEmail, privateKey };
  }

  return null;
}

const globalForFirebase = globalThis as unknown as {
  __clipstackFirebaseApp?: App;
  __clipstackFirestore?: Firestore;
};

export function getFirebaseAdminApp(): App {
  if (globalForFirebase.__clipstackFirebaseApp) {
    return globalForFirebase.__clipstackFirebaseApp;
  }

  const existing = getApps()[0];
  if (existing) {
    globalForFirebase.__clipstackFirebaseApp = existing;
    return existing;
  }

  const projectId =
    process.env.FIREBASE_PROJECT_ID?.trim() ||
    process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID?.trim();

  // Local Firestore emulator support requires only a project ID
  if (process.env.FIRESTORE_EMULATOR_HOST) {
    const app = initializeApp({ projectId: projectId || "demo-clipstack" });
    globalForFirebase.__clipstackFirebaseApp = app;
    return app;
  }

  const serviceAccount = parseServiceAccountFromEnv();
  if (serviceAccount) {
    const app = initializeApp({
      credential: cert(serviceAccount),
      projectId: serviceAccount.projectId,
    });
    globalForFirebase.__clipstackFirebaseApp = app;
    return app;
  }

  // Fallback to Application Default Credentials (GOOGLE_APPLICATION_CREDENTIALS, GCP metadata, etc.)
  const app = initializeApp(projectId ? { projectId } : undefined);
  globalForFirebase.__clipstackFirebaseApp = app;
  return app;
}

export function getDb(): Firestore {
  if (!globalForFirebase.__clipstackFirestore) {
    const db = getFirestore(getFirebaseAdminApp());
    try {
      db.settings({ ignoreUndefinedProperties: true });
    } catch {
      // settings() can only be called once per Firestore instance
    }
    globalForFirebase.__clipstackFirestore = db;
  }
  return globalForFirebase.__clipstackFirestore;
}

/**
 * Strips `undefined` values from a shallow record while preserving `null`.
 */
export function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<T>;
}

/**
 * Converts Firestore-like values (Date, Timestamp-like) safely to ISO string or null.
 */
export function toIsoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (value instanceof Date) return value.toISOString();
  if (
    typeof value === "object" &&
    "toDate" in value &&
    typeof (value as { toDate?: unknown }).toDate === "function"
  ) {
    return (value as { toDate: () => Date }).toDate().toISOString();
  }
  return String(value);
}

/**
 * Splits an array into chunks of at most `size` items (useful for Firestore `in`
 * queries capped at 30 items and batch writes capped at 500 ops).
 */
export function chunkArray<T>(items: T[], size: number): T[][] {
  if (size <= 0) return [items];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/**
 * Deletes documents in batches of 400 (safely below Firestore's 500-op limit).
 */
export async function batchDeleteRefs(
  db: Firestore,
  refs: FirebaseFirestore.DocumentReference[],
): Promise<number> {
  if (refs.length === 0) return 0;
  let deleted = 0;
  for (const chunk of chunkArray(refs, 400)) {
    const batch = db.batch();
    for (const ref of chunk) {
      batch.delete(ref);
    }
    await withFirestoreRetry(() => batch.commit(), {
      label: "firestore:batchDeleteRefs",
    });
    deleted += chunk.length;
  }
  return deleted;
}

/**
 * Returns `true` if an error looks like a transient Firestore/gRPC error
 * (unavailable, deadline exceeded, aborted transaction, resource exhausted,
 * or transient socket/DNS timeout).
 */
export function isTransientFirestoreError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (
    code === 14 ||
    code === 4 ||
    code === 10 ||
    code === 8 ||
    code === "UNAVAILABLE" ||
    code === "DEADLINE_EXCEEDED" ||
    code === "ABORTED" ||
    code === "RESOURCE_EXHAUSTED"
  ) {
    return true;
  }
  const msg =
    err instanceof Error
      ? err.message
      : String((err as { message?: unknown }).message ?? "");
  return /14\s+unavailable|unavailable|deadline[ _]?exceeded|no connection established|econnreset|econnrefused|etimedout|epipe|eai_again|enotfound|socket hang up|aborted/i.test(
    msg,
  );
}

export interface RetryWithBackoffOptions {
  label?: string;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Retries a Firestore operation with exponential backoff + jitter on transient
 * gRPC / network errors (e.g. `14 UNAVAILABLE`, `ETIMEDOUT`, `DEADLINE_EXCEEDED`).
 */
export async function withFirestoreRetry<T>(
  operation: () => Promise<T>,
  opts?: RetryWithBackoffOptions,
): Promise<T> {
  const maxAttempts = Math.max(1, opts?.maxAttempts ?? 5);
  const baseDelayMs = Math.max(50, opts?.baseDelayMs ?? 1000);
  const maxDelayMs = Math.max(baseDelayMs, opts?.maxDelayMs ?? 15_000);
  const label = opts?.label ?? "firestore";
  const sleep =
    opts?.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return await operation();
    } catch (err) {
      if (attempt >= maxAttempts || !isTransientFirestoreError(err)) {
        throw err;
      }
      const expDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const jitter = Math.floor(Math.random() * Math.min(500, expDelay * 0.25));
      const delay = expDelay + jitter;
      console.warn(
        `[${label}] Transient Firestore error (${err instanceof Error ? err.message : String(err)}); retrying attempt ${attempt + 1}/${maxAttempts} in ${delay}ms...`,
      );
      await sleep(delay);
    }
  }
}

/**
 * Fetches documents by IDs via `db.getAll` (automatically chunked), returning
 * a Map of `id -> data` for docs that exist.
 */
export async function getDocsByIds<T = Record<string, unknown>>(
  db: Firestore,
  collectionName: string,
  ids: string[],
): Promise<Map<string, T>> {
  const uniqueIds = Array.from(
    new Set(ids.filter((id) => typeof id === "string" && id.trim().length > 0)),
  );
  const result = new Map<string, T>();
  if (uniqueIds.length === 0) return result;
  const col = db.collection(collectionName);
  for (const chunk of chunkArray(uniqueIds, 200)) {
    const refs = chunk.map((id) => col.doc(id));
    const snaps = await withFirestoreRetry(() => db.getAll(...refs), {
      label: "firestore:getDocsByIds",
    });
    for (const snap of snaps) {
      if (snap.exists) {
        result.set(snap.id, { id: snap.id, ...(snap.data() as Record<string, unknown>) } as T);
      }
    }
  }
  return result;
}

import {
  type CleanupExpiredMediaJobPayload,
  getPlanConfig,
  isAdminEmail,
  isProjectProtectedFromFreeCleanup,
  resolveUserSubscriptionEntitlement,
} from "@clipstack/shared";
import {
  batchDeleteRefs,
  COLLECTIONS,
  getDocsByIds,
} from "@clipstack/shared/firestore";
import { deleteObjectsFromS3 } from "@clipstack/shared/storage";
import { db } from "../db.js";

export interface CleanupExpiredMediaResult {
  retentionDays: number;
  dryRun: boolean;
  scannedProjects: number;
  purgedProjects: number;
  deletedObjects: number;
  failedProjects: number;
}

/** No-op on Firestore (kept for worker startup compatibility). */
export async function ensureRetentionSchema(): Promise<void> {
  return undefined;
}

export function resolveRetentionDays(override?: number): number {
  const defaultFreeRetentionDays =
    getPlanConfig("free").mediaRetentionDays ?? 30;
  const raw =
    override ??
    Number.parseInt(
      process.env.FREE_MEDIA_RETENTION_DAYS ||
        String(defaultFreeRetentionDays),
      10,
    );
  if (!Number.isFinite(raw) || raw < 1) {
    return defaultFreeRetentionDays;
  }
  return Math.floor(raw);
}

/**
 * Deletes expired Free-tier projects and all associated R2 objects (source,
 * proxy, audio, JSON blobs, rendered clips, and SRTs) older than `retentionDays`.
 */
export async function processCleanupExpiredMediaJob(
  payload: CleanupExpiredMediaJobPayload = {},
): Promise<CleanupExpiredMediaResult> {
  const retentionDays = resolveRetentionDays(payload.retentionDays);
  const batchSize = Math.min(
    500,
    Math.max(1, Math.floor(payload.batchSize ?? 100)),
  );
  const dryRun = Boolean(payload.dryRun);
  const cutoffIso = new Date(
    Date.now() - retentionDays * 24 * 60 * 60 * 1000,
  ).toISOString();

  let scannedProjects = 0;
  let purgedProjects = 0;
  let deletedObjects = 0;
  let failedProjects = 0;
  const skippedIds = new Set<string>();

  let lastCreatedAt: string | null = null;
  let lastDoc: FirebaseFirestore.QueryDocumentSnapshot | null = null;

  while (true) {
    let q = db
      .collection(COLLECTIONS.projects)
      .where("created_at", "<", cutoffIso)
      .orderBy("created_at", "asc")
      .limit(batchSize);
    if (lastDoc) {
      q = q.startAfter(lastDoc);
    }

    const snap = await q.get();
    if (snap.empty) break;
    lastDoc = snap.docs[snap.docs.length - 1]!;
    lastCreatedAt = String(lastDoc.data().created_at ?? "");

    const candidateDocs = snap.docs.filter((doc) => {
      if (skippedIds.has(doc.id)) return false;
      const status = String(doc.data().status ?? "");
      return !["uploading", "ingesting", "transcribing", "analyzing"].includes(status);
    });

    if (candidateDocs.length === 0) {
      if (snap.size < batchSize) break;
      continue;
    }

    const userIds = candidateDocs.map((d) => String(d.data().user_id ?? ""));
    const teamIds = candidateDocs
      .map((d) => (typeof d.data().team_id === "string" ? String(d.data().team_id) : ""))
      .filter(Boolean);

    const [usersMap, teamsMap] = await Promise.all([
      getDocsByIds<Record<string, unknown>>(db, COLLECTIONS.users, userIds),
      getDocsByIds<Record<string, unknown>>(db, COLLECTIONS.teams, teamIds),
    ]);
    const teamOwnerIds = Array.from(teamsMap.values())
      .map((t) => String(t.owner_user_id ?? ""))
      .filter(Boolean);
    const teamOwnersMap = await getDocsByIds<Record<string, unknown>>(
      db,
      COLLECTIONS.users,
      teamOwnerIds,
    );

    const paidHistoryCache = new Map<string, boolean>();
    const hasPriorPaidBillingEvent = async (ownerId: string): Promise<boolean> => {
      if (!ownerId) return false;
      if (paidHistoryCache.has(ownerId)) {
        return paidHistoryCache.get(ownerId)!;
      }
      const evSnap = await db
        .collection(COLLECTIONS.billingEvents)
        .where("user_id", "==", ownerId)
        .limit(10)
        .get();
      const found = evSnap.docs.some((d) => {
        const tier = String(d.data().plan_tier ?? "");
        return tier === "starter" || tier === "pro";
      });
      paidHistoryCache.set(ownerId, found);
      return found;
    };

    const eligible: FirebaseFirestore.QueryDocumentSnapshot[] = [];
    for (const doc of candidateDocs) {
      const p = doc.data() as Record<string, unknown>;
      const ownerId = String(p.user_id ?? "");
      const owner = usersMap.get(ownerId);
      const team =
        typeof p.team_id === "string" ? teamsMap.get(p.team_id) : undefined;
      const billingOwnerId =
        team && typeof team.owner_user_id === "string" && team.owner_user_id
          ? team.owner_user_id
          : ownerId;
      const billingOwner =
        team && typeof team.owner_user_id === "string"
          ? teamOwnersMap.get(team.owner_user_id) ?? owner
          : owner;

      const ownerEmail = String(owner?.email ?? "");
      const billingEmail = String(billingOwner?.email ?? "");
      if (isAdminEmail(ownerEmail) || isAdminEmail(billingEmail)) {
        skippedIds.add(doc.id);
        continue;
      }

      const entitlement = resolveUserSubscriptionEntitlement(billingOwner);
      // Skip active, grace-period, manual-grant, or any user who previously paid
      // so downgrading or lapsing never deletes projects or exported videos.
      if (entitlement.effectivePlanTier !== "free") {
        continue;
      }

      const quickProtected = isProjectProtectedFromFreeCleanup({
        projectCreatedAt:
          typeof p.created_at === "string" ? p.created_at : null,
        billingOwner,
      });
      if (quickProtected) {
        skippedIds.add(doc.id);
        continue;
      }

      const priorPaidEvent = await hasPriorPaidBillingEvent(billingOwnerId);
      if (
        isProjectProtectedFromFreeCleanup({
          projectCreatedAt:
            typeof p.created_at === "string" ? p.created_at : null,
          billingOwner,
          hasPriorPaidEvent: priorPaidEvent,
        })
      ) {
        skippedIds.add(doc.id);
        continue;
      }

      eligible.push(doc);
    }

    scannedProjects += eligible.length;

    for (const doc of eligible) {
      const p = doc.data() as Record<string, unknown>;
      const clipsSnap = await db
        .collection(COLLECTIONS.clips)
        .where("project_id", "==", doc.id)
        .get();
      const hasActiveRender = clipsSnap.docs.some((c) => {
        const st = String(c.data().status ?? "");
        return st === "queued" || st === "rendering";
      });
      if (hasActiveRender) {
        skippedIds.add(doc.id);
        continue;
      }

      const transcriptSnap = await db
        .collection(COLLECTIONS.transcripts)
        .doc(doc.id)
        .get();
      const transcriptKey = transcriptSnap.exists
        ? (transcriptSnap.data()?.words_r2_key as string | null | undefined)
        : null;

      const keysToDelete: Array<string | null | undefined> = [
        p.source_r2_key as string | null | undefined,
        p.proxy_r2_key as string | null | undefined,
        p.audio_r2_key as string | null | undefined,
        p.face_track_r2_key as string | null | undefined,
        p.edit_timeline_r2_key as string | null | undefined,
        transcriptKey,
        ...clipsSnap.docs.flatMap((c) => [
          c.data().output_r2_key as string | null | undefined,
          c.data().srt_r2_key as string | null | undefined,
        ]),
      ];

      if (dryRun) {
        const validCount = keysToDelete.filter((k) => Boolean(k && k.trim())).length;
        console.log(
          `[cleanup-media:dry-run] Would auto-clear Free project "${String(p.title ?? doc.id)}" (${doc.id}) and delete ${validCount} S3 object(s)`,
        );
        continue;
      }

      try {
        const removedCount = await deleteObjectsFromS3(keysToDelete);
        const assetsSnap = await db
          .collection(COLLECTIONS.writtenAssets)
          .where("project_id", "==", doc.id)
          .get();
        await batchDeleteRefs(db, [
          ...clipsSnap.docs.map((d) => d.ref),
          ...assetsSnap.docs.map((d) => d.ref),
          ...(transcriptSnap.exists ? [transcriptSnap.ref] : []),
          doc.ref,
        ]);
        deletedObjects += removedCount;
        purgedProjects += 1;
      } catch (err) {
        failedProjects += 1;
        skippedIds.add(doc.id);
        console.error(
          `[cleanup-media] Failed to auto-clear Free project ${doc.id}:`,
          err instanceof Error ? err.message : err,
        );
      }
    }

    if (dryRun || snap.size < batchSize || !lastCreatedAt) break;
  }

  console.log(
    `[cleanup-media] Sweep complete (retentionDays=${retentionDays}, dryRun=${dryRun}): scanned=${scannedProjects}, cleared=${purgedProjects}, deletedObjects=${deletedObjects}, failed=${failedProjects}`,
  );

  return {
    retentionDays,
    dryRun,
    scannedProjects,
    purgedProjects,
    deletedObjects,
    failedProjects,
  };
}

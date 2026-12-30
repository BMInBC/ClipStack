/**
 * Idempotent migration script to backfill unified per-billing-owner credit counters:
 *   credit_usage_counters/owner_<billingOwnerId>_<activePeriodKey>
 *
 * Usage (from repo root):
 *   # 1. Dry run (default, read-only):
 *   node --env-file=apps/worker/.env scripts/migrate-unified-credit-counters.mjs --dry-run
 *
 *   # 2. Apply (automatically writes backup JSON first; safe to run multiple times):
 *   node --env-file=apps/worker/.env scripts/migrate-unified-credit-counters.mjs --apply
 *
 *   # 3. Rollback to exact pre-migration counters:
 *   node --env-file=apps/worker/.env scripts/migrate-unified-credit-counters.mjs --rollback scripts/backups/<file>.json
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  getCurrentPeriodKey,
  getEffectiveMonthlyCredits,
  resolveCreditPeriodKey,
  resolveUserSubscriptionEntitlement,
} from "../packages/shared/dist/index.js";
import {
  COLLECTIONS,
  creditCounterKey,
  getDb,
  nowIso,
} from "../packages/shared/dist/firestore.js";

const args = process.argv.slice(2);
const isApply = args.includes("--apply");
const rollbackIdx = args.indexOf("--rollback");
const rollbackFile = rollbackIdx >= 0 ? args[rollbackIdx + 1] : null;

const db = getDb();

async function runRollback(backupPath) {
  const raw = await readFile(backupPath, "utf8");
  const backup = JSON.parse(raw);
  const col = db.collection(COLLECTIONS.creditUsageCounters);

  // Remove any owner_* counters created during migration that weren't in backup
  const currentSnap = await col.get();
  const backupById = new Map(backup.counters.map((c) => [c.id, c.data]));

  const batch = db.batch();
  let restored = 0;
  let deleted = 0;
  for (const doc of currentSnap.docs) {
    if (!backupById.has(doc.id) && doc.id.startsWith("owner_")) {
      batch.delete(doc.ref);
      deleted += 1;
    }
  }
  for (const [id, data] of backupById.entries()) {
    batch.set(col.doc(id), data);
    restored += 1;
  }
  await batch.commit();
  console.log(
    JSON.stringify({
      mode: "rollback",
      backupPath,
      restored,
      deletedNewOwnerCounters: deleted,
    }, null, 2),
  );
}

async function runMigration() {
  const now = new Date();
  const calendarPeriodKey = getCurrentPeriodKey(now);

  const [usersSnap, teamsSnap, ledgerSnap, countersSnap] = await Promise.all([
    db.collection(COLLECTIONS.users).get(),
    db.collection(COLLECTIONS.teams).get(),
    db.collection(COLLECTIONS.creditLedger).get(),
    db.collection(COLLECTIONS.creditUsageCounters).get(),
  ]);

  const usersById = new Map(usersSnap.docs.map((d) => [d.id, d.data()]));
  const teamOwnerByTeamId = new Map(
    teamsSnap.docs.map((d) => [d.id, String(d.data().owner_user_id || "")]),
  );
  const existingCounters = new Map(
    countersSnap.docs.map((d) => [d.id, d.data()]),
  );

  // Group ledger rows by billingOwnerId for each owner's active billing period
  const usageByOwner = new Map();
  const personalByOwner = new Map();
  const teamByOwner = new Map();

  for (const doc of ledgerSnap.docs) {
    const row = doc.data();
    const amount = Number(row.amount ?? 0);
    if (!Number.isFinite(amount)) continue;
    const delta = amount < 0 || row.reason === "analysis_refund" ? -amount : 0;
    if (delta === 0) continue;

    const teamId =
      typeof row.team_id === "string" && row.team_id ? row.team_id : null;
    const billingOwnerId =
      (typeof row.billing_owner_id === "string" && row.billing_owner_id
        ? row.billing_owner_id
        : null) ||
      (teamId ? teamOwnerByTeamId.get(teamId) : null) ||
      String(row.user_id || "");
    if (!billingOwnerId) continue;

    const ownerDoc = usersById.get(billingOwnerId);
    const activePeriodKey = resolveCreditPeriodKey(ownerDoc, now);
    const rowPeriodKey = String(row.period_key || "");
    const rowCreatedMs = Date.parse(String(row.created_at || "")) || 0;

    // Include rows matching activePeriodKey, OR for paid users transitioning
    // from calendar month to sub_YYYY-MM-DD, include rows from the current
    // subscription period (or current calendar month if current_period_start unset)
    let belongsToActivePeriod = rowPeriodKey === activePeriodKey;
    if (!belongsToActivePeriod && activePeriodKey.startsWith("sub_")) {
      const periodStartMs = ownerDoc?.current_period_start
        ? Date.parse(String(ownerDoc.current_period_start))
        : NaN;
      if (Number.isFinite(periodStartMs) && rowCreatedMs >= periodStartMs) {
        belongsToActivePeriod = true;
      } else if (rowPeriodKey === calendarPeriodKey) {
        belongsToActivePeriod = true;
      }
    }
    if (!belongsToActivePeriod) continue;

    usageByOwner.set(
      billingOwnerId,
      (usageByOwner.get(billingOwnerId) ?? 0) + delta,
    );
    if (teamId) {
      teamByOwner.set(
        billingOwnerId,
        (teamByOwner.get(billingOwnerId) ?? 0) + delta,
      );
    } else {
      personalByOwner.set(
        billingOwnerId,
        (personalByOwner.get(billingOwnerId) ?? 0) + delta,
      );
    }
  }

  const plan = [];
  for (const [ownerId, rawUsed] of usageByOwner.entries()) {
    const ownerDoc = usersById.get(ownerId) || {};
    const email = String(ownerDoc.email || "(unknown)");
    const ent = resolveUserSubscriptionEntitlement(ownerDoc, now.getTime());
    const extraSeats = Math.max(0, Number(ownerDoc.extra_seats || 0) || 0);
    const poolTotal = getEffectiveMonthlyCredits(ent.effectivePlanTier, extraSeats);
    const activePeriodKey = resolveCreditPeriodKey(ownerDoc, now);
    const counterId = creditCounterKey({
      kind: "owner",
      ownerUserId: ownerId,
      periodKey: activePeriodKey,
    });
    const combinedUsed = Math.max(0, rawUsed);
    plan.push({
      ownerId,
      email,
      effectivePlanTier: ent.effectivePlanTier,
      activePeriodKey,
      counterId,
      personalUsed: Math.max(0, personalByOwner.get(ownerId) ?? 0),
      teamUsed: Math.max(0, teamByOwner.get(ownerId) ?? 0),
      combinedUsed,
      poolTotal,
      remaining: Math.max(0, poolTotal - combinedUsed),
      existingOwnerCounter: existingCounters.get(counterId)?.used ?? null,
    });
  }

  if (!isApply) {
    console.log(
      JSON.stringify(
        {
          mode: "dry-run",
          calendarPeriodKey,
          ownersToMigrate: plan.length,
          plan,
        },
        null,
        2,
      ),
    );
    return;
  }

  const backupDir = path.resolve("scripts/backups");
  await mkdir(backupDir, { recursive: true });
  const backupPath = path.join(
    backupDir,
    `credit-counters-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
  );
  await writeFile(
    backupPath,
    JSON.stringify(
      {
        createdAt: nowIso(),
        counters: countersSnap.docs.map((d) => ({ id: d.id, data: d.data() })),
      },
      null,
      2,
    ),
    "utf8",
  );

  const ts = nowIso();
  const batch = db.batch();
  for (const item of plan) {
    batch.set(
      db.collection(COLLECTIONS.creditUsageCounters).doc(item.counterId),
      {
        used: item.combinedUsed,
        billing_owner_id: item.ownerId,
        period_key: item.activePeriodKey,
        migrated_at: ts,
        updated_at: ts,
      },
      { merge: true },
    );
  }
  await batch.commit();

  console.log(
    JSON.stringify(
      {
        mode: "applied",
        backupPath,
        written: plan.length,
        plan,
      },
      null,
      2,
    ),
  );
}

if (rollbackFile) {
  await runRollback(rollbackFile);
} else {
  await runMigration();
}
process.exit(0);

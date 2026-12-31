import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeMemberCapAvailability,
  evaluateCreditCheck,
  formatMemberCapSummary,
  getCurrentPeriodKey,
} from "@clipstack/shared";
import { COLLECTIONS, creditCounterKey } from "@clipstack/shared/firestore";
import {
  checkAndChargeProjectAnalysisCredits,
  InsufficientCreditsError,
  refundProjectAnalysisCredits,
} from "../src/credits.js";
import { installInMemoryFirestore } from "./mock-firestore.js";

function seedTwoAccountTeam(fs: ReturnType<typeof installInMemoryFirestore>, opts?: {
  memberCap?: number | null;
  poolUsed?: number;
  memberUsed?: number;
}) {
  const periodKey = getCurrentPeriodKey();
  const ownerId = "owner-1";
  const memberId = "member-2";
  const teamId = "team-acme";
  const memberRowId = "tm-row-2";

  fs.seedDoc(COLLECTIONS.users, ownerId, {
    id: ownerId,
    email: "owner@example.com",
    plan_tier: "starter", // 300 credits/mo
    subscription_status: "active",
    extra_seats: 0,
    monthly_sec_used: 0,
  });
  fs.seedDoc(COLLECTIONS.users, memberId, {
    id: memberId,
    email: "member2@example.com",
    plan_tier: "free", // 30 personal credits/mo
    subscription_status: "inactive",
    extra_seats: 0,
    monthly_sec_used: 0,
  });
  fs.seedDoc(COLLECTIONS.teams, teamId, {
    id: teamId,
    name: "Acme Studio",
    owner_user_id: ownerId,
    created_at: new Date().toISOString(),
  });
  fs.seedDoc(COLLECTIONS.teamMembers, "tm-row-1", {
    id: "tm-row-1",
    team_id: teamId,
    user_id: ownerId,
    role: "owner",
    monthly_credit_cap: null,
    created_at: new Date().toISOString(),
  });
  fs.seedDoc(COLLECTIONS.teamMembers, memberRowId, {
    id: memberRowId,
    team_id: teamId,
    user_id: memberId,
    role: "editor",
    monthly_credit_cap: opts?.memberCap ?? 50,
    created_at: new Date().toISOString(),
  });

  if (typeof opts?.poolUsed === "number") {
    fs.seedDoc(
      COLLECTIONS.creditUsageCounters,
      creditCounterKey({ kind: "owner", ownerUserId: ownerId, periodKey }),
      { used: opts.poolUsed, period_key: periodKey },
    );
  }
  if (typeof opts?.memberUsed === "number") {
    fs.seedDoc(
      COLLECTIONS.creditUsageCounters,
      creditCounterKey({ kind: "team_member", teamId, userId: memberId, periodKey }),
      { used: opts.memberUsed, period_key: periodKey },
    );
  }

  return { periodKey, ownerId, memberId, teamId, memberRowId };
}

describe("Member caps & removed members (two-account simulation)", () => {
  it("computes Y = min(remainingCap, poolRemainder) and formats exact message", () => {
    // Limited by member cap (50 - 20 = 30 < 200)
    const capTight = computeMemberCapAvailability({
      poolRemaining: 200,
      memberMonthlyCap: 50,
      memberUsed: 20,
    });
    assert.equal(capTight.available, 30);
    assert.equal(capTight.limitedByPool, false);
    assert.equal(
      formatMemberCapSummary({
        limit: capTight.limit!,
        used: capTight.used,
        available: capTight.available,
      }),
      "Your limit: 50. Used: 20. You can use: 30",
    );

    // Limited by shared pool remainder (12 < 50 - 20 = 30)
    const poolTight = computeMemberCapAvailability({
      poolRemaining: 12,
      memberMonthlyCap: 50,
      memberUsed: 20,
    });
    assert.equal(poolTight.available, 12);
    assert.equal(poolTight.limitedByPool, true);
    assert.equal(
      formatMemberCapSummary({
        limit: poolTight.limit!,
        used: poolTight.used,
        available: poolTight.available,
      }),
      "Your limit: 50. Used: 20. You can use: 12",
    );

    // Cap lowered below used -> available is 0, never negative
    const lowered = computeMemberCapAvailability({
      poolRemaining: 200,
      memberMonthlyCap: 20,
      memberUsed: 35,
    });
    assert.equal(lowered.remainingCap, 0);
    assert.equal(lowered.available, 0);
    assert.equal(
      formatMemberCapSummary({
        limit: lowered.limit!,
        used: lowered.used,
        available: lowered.available,
      }),
      "Your limit: 20. Used: 35. You can use: 0",
    );

    // Check error message when video needs more than allowed
    const check = evaluateCreditCheck({
      planTier: "starter",
      usedCreditsInPeriod: 35,
      requiredCredits: 10,
      memberMonthlyCap: 50,
      memberUsedInPeriod: 42,
    });
    assert.equal(check.allowed, false);
    assert.match(check.reason ?? "", /Your limit: 50\. Used: 42\. You can use: 8/);
  });

  it("enforces member cap atomically across simultaneous uploads (only one 30cr upload fits under 50cr cap)", async () => {
    const fs = installInMemoryFirestore();
    const { periodKey, ownerId, memberId, teamId } = seedTwoAccountTeam(fs, {
      memberCap: 50,
    });

    fs.seedDoc(COLLECTIONS.projects, "proj-a", {
      id: "proj-a",
      user_id: memberId,
      team_id: teamId,
      title: "Upload A",
      duration_sec: 1800, // 30 credits
      analysis_credits_charged: 0,
      analysis_charged_at: null,
    });
    fs.seedDoc(COLLECTIONS.projects, "proj-b", {
      id: "proj-b",
      user_id: memberId,
      team_id: teamId,
      title: "Upload B",
      duration_sec: 1800, // 30 credits
      analysis_credits_charged: 0,
      analysis_charged_at: null,
    });

    const results = await Promise.allSettled([
      checkAndChargeProjectAnalysisCredits("proj-a", 1800),
      checkAndChargeProjectAnalysisCredits("proj-b", 1800),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(rejected[0]!.reason instanceof InsufficientCreditsError);
    assert.match(
      (rejected[0]!.reason as Error).message,
      /Your limit: 50\. Used: 30\. You can use: 20/,
    );

    const ownerCounter = fs.getDoc(
      COLLECTIONS.creditUsageCounters,
      creditCounterKey({ kind: "owner", ownerUserId: ownerId, periodKey }),
    );
    const memberCounter = fs.getDoc(
      COLLECTIONS.creditUsageCounters,
      creditCounterKey({ kind: "team_member", teamId, userId: memberId, periodKey }),
    );
    assert.equal(ownerCounter?.used, 30);
    assert.equal(memberCounter?.used, 30);
  });

  it("refunds both shared pool AND member cap counter on failed job", async () => {
    const fs = installInMemoryFirestore();
    const { periodKey, ownerId, memberId, teamId } = seedTwoAccountTeam(fs, {
      memberCap: 50,
    });

    fs.seedDoc(COLLECTIONS.projects, "proj-fail", {
      id: "proj-fail",
      user_id: memberId,
      team_id: teamId,
      title: "Failing Video",
      duration_sec: 1200, // 20 credits
      analysis_credits_charged: 0,
      analysis_charged_at: null,
    });

    const charged = await checkAndChargeProjectAnalysisCredits("proj-fail", 1200);
    assert.equal(charged.charged, 20);
    assert.equal(
      fs.getDoc(
        COLLECTIONS.creditUsageCounters,
        creditCounterKey({ kind: "team_member", teamId, userId: memberId, periodKey }),
      )?.used,
      20,
    );

    const refund = await refundProjectAnalysisCredits("proj-fail");
    assert.equal(refund.refunded, 20);

    assert.equal(
      fs.getDoc(
        COLLECTIONS.creditUsageCounters,
        creditCounterKey({ kind: "owner", ownerUserId: ownerId, periodKey }),
      )?.used,
      0,
    );
    assert.equal(
      fs.getDoc(
        COLLECTIONS.creditUsageCounters,
        creditCounterKey({ kind: "team_member", teamId, userId: memberId, periodKey }),
      )?.used,
      0,
    );
  });

  it("blocks new analysis when cap is lowered below used without touching existing work, and blocks removed members immediately", async () => {
    const fs = installInMemoryFirestore();
    const { ownerId, memberId, teamId, memberRowId, periodKey } = seedTwoAccountTeam(fs, {
      memberCap: 50,
    });

    // Member analyzes 30cr project (succeeds)
    fs.seedDoc(COLLECTIONS.projects, "proj-existing", {
      id: "proj-existing",
      user_id: memberId,
      team_id: teamId,
      title: "Existing Project",
      duration_sec: 1800,
      analysis_credits_charged: 0,
      analysis_charged_at: null,
    });
    fs.seedDoc(COLLECTIONS.clips, "clip-existing", {
      id: "clip-existing",
      project_id: "proj-existing",
      title: "Saved Clip",
    });
    await checkAndChargeProjectAnalysisCredits("proj-existing", 1800);

    // Owner lowers cap to 20 (below used=30)
    fs.seedDoc(COLLECTIONS.teamMembers, memberRowId, {
      ...fs.getDoc(COLLECTIONS.teamMembers, memberRowId)!,
      monthly_credit_cap: 20,
    });

    // New 1-credit project is blocked, existing project & clip remain intact
    fs.seedDoc(COLLECTIONS.projects, "proj-blocked", {
      id: "proj-blocked",
      user_id: memberId,
      team_id: teamId,
      title: "Blocked New Video",
      duration_sec: 60,
      analysis_credits_charged: 0,
      analysis_charged_at: null,
    });
    await assert.rejects(
      () => checkAndChargeProjectAnalysisCredits("proj-blocked", 60),
      /Your limit: 20\. Used: 30\. You can use: 0/,
    );
    assert.ok(fs.getDoc(COLLECTIONS.projects, "proj-existing"));
    assert.ok(fs.getDoc(COLLECTIONS.clips, "clip-existing"));

    // Owner's personal project draws from the same owner pool, leaving team member usage cleanly separable
    fs.seedDoc(COLLECTIONS.projects, "proj-owner-personal", {
      id: "proj-owner-personal",
      user_id: ownerId,
      team_id: null,
      title: "Owner Personal Video",
      duration_sec: 600, // 10 credits
      analysis_credits_charged: 0,
      analysis_charged_at: null,
    });
    await checkAndChargeProjectAnalysisCredits("proj-owner-personal", 600);
    const poolUsed = Number(
      fs.getDoc(
        COLLECTIONS.creditUsageCounters,
        creditCounterKey({ kind: "owner", ownerUserId: ownerId, periodKey }),
      )?.used ?? 0,
    );
    const memberUsed = Number(
      fs.getDoc(
        COLLECTIONS.creditUsageCounters,
        creditCounterKey({ kind: "team_member", teamId, userId: memberId, periodKey }),
      )?.used ?? 0,
    );
    assert.equal(poolUsed, 40);
    assert.equal(memberUsed, 30);
    assert.equal(poolUsed - memberUsed, 10); // owner's personal usage

    // Remove second account from team -> worker immediately rejects queued team job
    fs.collections.get(COLLECTIONS.teamMembers)?.delete(memberRowId);
    await assert.rejects(
      () => checkAndChargeProjectAnalysisCredits("proj-blocked", 60),
      /no longer have access to this team workspace/i,
    );

    // Second account's personal workspace project is completely unaffected!
    fs.seedDoc(COLLECTIONS.projects, "proj-member-personal", {
      id: "proj-member-personal",
      user_id: memberId,
      team_id: null,
      title: "Member Personal Video",
      duration_sec: 300, // 5 credits from their own Free 30cr plan
      analysis_credits_charged: 0,
      analysis_charged_at: null,
    });
    const personalCharge = await checkAndChargeProjectAnalysisCredits(
      "proj-member-personal",
      300,
    );
    assert.equal(personalCharge.charged, 5);
  });
});

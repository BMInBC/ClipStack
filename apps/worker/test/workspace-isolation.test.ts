import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  canUseAspectRatio,
  canUseExportResolution,
  getEffectiveMonthlyCredits,
  getPlanConfig,
  hasPlanFeature,
  isAdminEmail,
  resolveCreditPeriodKey,
  resolveUserSubscriptionEntitlement,
} from "@clipstack/shared";
import { creditCounterKey } from "@clipstack/shared/firestore";

interface SimUser {
  id: string;
  email: string;
  plan_tier: "free" | "starter" | "pro";
  subscription_status: "active" | "inactive";
  current_period_start?: string | null;
  current_period_end?: string | null;
  extra_seats: number;
}

class WorkspaceIsolationSimulator {
  users = new Map<string, SimUser>();
  teams = new Map<string, { id: string; name: string; owner_user_id: string }>();
  members = new Map<string, { team_id: string; user_id: string; role: string }>();
  counters = new Map<string, number>();
  projects = new Map<
    string,
    { id: string; user_id: string; team_id: string | null; charged: number; billing_owner_id?: string }
  >();

  resolveWorkspaceSummary(userId: string, requestedTeamId: string | null) {
    const user = this.users.get(userId);
    assert.ok(user, `Missing user ${userId}`);
    const personalEnt = resolveUserSubscriptionEntitlement(user);

    let planTier = personalEnt.effectivePlanTier;
    let billingOwnerId = userId;
    let billingOwner: SimUser = user;
    let team: { id: string; name: string; role: string } | null = null;

    if (requestedTeamId !== null) {
      const mem = Array.from(this.members.values()).find(
        (m) => m.user_id === userId && m.team_id === requestedTeamId,
      );
      if (mem) {
        const t = this.teams.get(requestedTeamId);
        if (t) {
          const owner = this.users.get(t.owner_user_id);
          assert.ok(owner);
          const ownerEnt = resolveUserSubscriptionEntitlement(owner);
          planTier = ownerEnt.effectivePlanTier;
          billingOwnerId = owner.id;
          billingOwner = owner;
          team = { id: t.id, name: t.name, role: mem.role };
        }
      }
    }

    const periodKey = resolveCreditPeriodKey(
      billingOwner as unknown as Record<string, unknown>,
    );
    const key = creditCounterKey({
      kind: "owner",
      ownerUserId: billingOwnerId,
      periodKey,
    });
    const used = this.counters.get(key) ?? 0;
    const total = getEffectiveMonthlyCredits(planTier, billingOwner.extra_seats);

    return {
      planTier,
      planConfig: getPlanConfig(planTier),
      monthlyCreditsTotal: total,
      usedCreditsThisMonth: used,
      remainingCredits: Math.max(0, total - used),
      periodKey,
      billingOwnerId,
      team,
    };
  }

  chargeProject(projectId: string, credits: number) {
    const proj = this.projects.get(projectId);
    assert.ok(proj, `Missing project ${projectId}`);
    const billingOwnerId = proj.team_id
      ? (this.teams.get(proj.team_id)?.owner_user_id ?? proj.user_id)
      : proj.user_id;
    const owner = this.users.get(billingOwnerId)!;
    const periodKey = resolveCreditPeriodKey(
      owner as unknown as Record<string, unknown>,
    );
    const key = creditCounterKey({
      kind: "owner",
      ownerUserId: billingOwnerId,
      periodKey,
    });
    const nextUsed = (this.counters.get(key) ?? 0) + credits;
    this.counters.set(key, nextUsed);
    proj.charged = credits;
    proj.billing_owner_id = billingOwnerId;
    return { billingOwnerId, nextUsed };
  }
}

describe("Workspace-Scoped Plan, Credits & Feature Limits (Free & Starter Members)", () => {
  it("isolates a Free team member from the Pro owner's pool and Pro features when Personal Workspace is selected", () => {
    assert.equal(isAdminEmail("fawz3724@gmail.com"), false);

    const sim = new WorkspaceIsolationSimulator();
    const futureEnd = new Date(Date.now() + 20 * 24 * 3600 * 1000).toISOString();
    const periodStart = "2026-12-01T00:00:00.000Z";

    // Pro owner with 118/600 used (482 remaining)
    const owner: SimUser = {
      id: "owner-1",
      email: "owner@clipstack.app",
      plan_tier: "pro",
      subscription_status: "active",
      current_period_start: periodStart,
      current_period_end: futureEnd,
      extra_seats: 0,
    };
    sim.users.set(owner.id, owner);
    const ownerPeriodKey = resolveCreditPeriodKey(
      owner as unknown as Record<string, unknown>,
    );
    sim.counters.set(
      creditCounterKey({ kind: "owner", ownerUserId: "owner-1", periodKey: ownerPeriodKey }),
      118,
    );

    // Free team member
    sim.users.set("free-member", {
      id: "free-member",
      email: "fawz3724@gmail.com",
      plan_tier: "free",
      subscription_status: "inactive",
      extra_seats: 0,
    });
    sim.teams.set("team-1", {
      id: "team-1",
      name: "Success Team",
      owner_user_id: "owner-1",
    });
    sim.members.set("tm-free", {
      team_id: "team-1",
      user_id: "free-member",
      role: "editor",
    });

    // 1. Personal Workspace -> Free plan (30/30), no Pro features
    const personal = sim.resolveWorkspaceSummary("free-member", null);
    assert.equal(personal.planTier, "free");
    assert.equal(personal.remainingCredits, 30);
    assert.equal(personal.monthlyCreditsTotal, 30);
    assert.equal(personal.team, null);
    assert.equal(canUseExportResolution(personal.planTier, "720p"), true);
    assert.equal(canUseExportResolution(personal.planTier, "1080p"), false);
    assert.equal(canUseExportResolution(personal.planTier, "4k"), false);
    assert.equal(canUseAspectRatio(personal.planTier, "1:1"), false);
    assert.equal(hasPlanFeature(personal.planTier, "moving_subject_tracking"), false);
    assert.equal(hasPlanFeature(personal.planTier, "link_import"), false);
    assert.equal(personal.planConfig.maxImportFileSizeBytes, 1024 * 1024 * 1024);

    // 2. Team Workspace -> Owner's Pro plan (482/600), labelled with team name, Pro features unlocked
    const teamWs = sim.resolveWorkspaceSummary("free-member", "team-1");
    assert.equal(teamWs.planTier, "pro");
    assert.equal(teamWs.remainingCredits, 482);
    assert.equal(teamWs.monthlyCreditsTotal, 600);
    assert.equal(teamWs.team?.name, "Success Team");
    assert.equal(canUseExportResolution(teamWs.planTier, "4k"), true);
    assert.equal(hasPlanFeature(teamWs.planTier, "moving_subject_tracking"), true);
    assert.equal(hasPlanFeature(teamWs.planTier, "link_import"), true);

    // 3. Personal project charges Free member's own pool (NOT owner's 482/600)
    sim.projects.set("proj-free-personal", {
      id: "proj-free-personal",
      user_id: "free-member",
      team_id: null,
      charged: 0,
    });
    const personalCharge = sim.chargeProject("proj-free-personal", 10);
    assert.equal(personalCharge.billingOwnerId, "free-member");

    // Switching back and forth never adds, resets, or merges credits
    assert.equal(sim.resolveWorkspaceSummary("free-member", null).remainingCredits, 20);
    assert.equal(sim.resolveWorkspaceSummary("free-member", "team-1").remainingCredits, 482);
  });

  it("isolates a Starter team member with existing usage (60/300 used) from the Pro owner's pool (482/600)", () => {
    const sim = new WorkspaceIsolationSimulator();
    const futureEnd = new Date(Date.now() + 20 * 24 * 3600 * 1000).toISOString();
    const periodStart = "2026-12-01T00:00:00.000Z";

    // Pro owner with 118/600 used (482 remaining)
    const owner: SimUser = {
      id: "owner-1",
      email: "owner@clipstack.app",
      plan_tier: "pro",
      subscription_status: "active",
      current_period_start: periodStart,
      current_period_end: futureEnd,
      extra_seats: 0,
    };
    sim.users.set(owner.id, owner);
    const ownerPeriodKey = resolveCreditPeriodKey(
      owner as unknown as Record<string, unknown>,
    );
    sim.counters.set(
      creditCounterKey({ kind: "owner", ownerUserId: "owner-1", periodKey: ownerPeriodKey }),
      118,
    );

    // Starter member who already used 60/300 credits (240 remaining)
    const starter: SimUser = {
      id: "starter-member",
      email: "starter.member@example.com",
      plan_tier: "starter",
      subscription_status: "active",
      current_period_start: periodStart,
      current_period_end: futureEnd,
      extra_seats: 0,
    };
    sim.users.set(starter.id, starter);
    const starterPeriodKey = resolveCreditPeriodKey(
      starter as unknown as Record<string, unknown>,
    );
    sim.counters.set(
      creditCounterKey({ kind: "owner", ownerUserId: "starter-member", periodKey: starterPeriodKey }),
      60,
    );

    sim.teams.set("team-1", {
      id: "team-1",
      name: "Success Team",
      owner_user_id: "owner-1",
    });
    sim.members.set("tm-starter", {
      team_id: "team-1",
      user_id: "starter-member",
      role: "editor",
    });

    // 1. Personal Workspace -> Starter (240/300), 1080p allowed, 4K & moving subject tracking blocked
    const personal = sim.resolveWorkspaceSummary("starter-member", null);
    assert.equal(personal.planTier, "starter");
    assert.equal(personal.remainingCredits, 240);
    assert.equal(personal.monthlyCreditsTotal, 300);
    assert.equal(canUseExportResolution(personal.planTier, "1080p"), true);
    assert.equal(canUseExportResolution(personal.planTier, "4k"), false);
    assert.equal(hasPlanFeature(personal.planTier, "moving_subject_tracking"), false);
    assert.equal(hasPlanFeature(personal.planTier, "link_import"), true);

    // 2. Team Workspace -> Owner's Pro (482/600), 4K & moving subject tracking allowed
    const teamWs = sim.resolveWorkspaceSummary("starter-member", "team-1");
    assert.equal(teamWs.planTier, "pro");
    assert.equal(teamWs.remainingCredits, 482);
    assert.equal(teamWs.monthlyCreditsTotal, 600);
    assert.equal(teamWs.team?.name, "Success Team");
    assert.equal(canUseExportResolution(teamWs.planTier, "4k"), true);
    assert.equal(hasPlanFeature(teamWs.planTier, "moving_subject_tracking"), true);

    // 3. Team project charges owner (482 -> 462); Starter member's personal 240/300 stays untouched!
    sim.projects.set("proj-team", {
      id: "proj-team",
      user_id: "starter-member",
      team_id: "team-1",
      charged: 0,
    });
    const teamCharge = sim.chargeProject("proj-team", 20);
    assert.equal(teamCharge.billingOwnerId, "owner-1");

    // 4. Personal project charges Starter member (240 -> 225); Owner's 462/600 stays untouched!
    sim.projects.set("proj-starter-personal", {
      id: "proj-starter-personal",
      user_id: "starter-member",
      team_id: null,
      charged: 0,
    });
    const personalCharge = sim.chargeProject("proj-starter-personal", 15);
    assert.equal(personalCharge.billingOwnerId, "starter-member");

    assert.equal(sim.resolveWorkspaceSummary("starter-member", null).remainingCredits, 225);
    assert.equal(sim.resolveWorkspaceSummary("starter-member", "team-1").remainingCredits, 462);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  evaluateCreditCheck,
  getEffectiveMonthlyCredits,
  resolveCreditPeriodKey,
} from "@clipstack/shared";
import { creditCounterKey } from "@clipstack/shared/firestore";

interface SimOwner {
  id: string;
  email: string;
  plan_tier: "free" | "starter" | "pro";
  subscription_status: "active" | "inactive";
  current_period_end: string | null;
  extra_seats: number;
  owned_team_id: string | null;
}

class UnifiedCreditSimulator {
  owners = new Map<string, SimOwner>();
  teams = new Map<string, { id: string; owner_user_id: string }>();
  counters = new Map<string, number>();
  projects = new Map<
    string,
    {
      id: string;
      user_id: string;
      team_id: string | null;
      charged: number;
      charged_at: string | null;
      billing_owner_id: string | null;
      period_key: string | null;
      ready_reprocess_count: number;
    }
  >();
  private txChain: Promise<unknown> = Promise.resolve();

  runTransaction<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.txChain.then(() => fn());
    this.txChain = next.catch(() => {});
    return next;
  }

  getOwnerRemaining(ownerId: string, now = new Date()): number {
    const owner = this.owners.get(ownerId)!;
    const periodKey = resolveCreditPeriodKey(
      {
        ...owner,
        bachs_subscription_id:
          owner.subscription_status === "active" ? "sub_1" : null,
      },
      now,
    );
    const key = creditCounterKey({ kind: "owner", ownerUserId: ownerId, periodKey });
    const used = this.counters.get(key) ?? 0;
    const total = getEffectiveMonthlyCredits(owner.plan_tier, owner.extra_seats);
    return Math.max(0, total - used);
  }

  createTeam(ownerId: string) {
    return this.runTransaction(async () => {
      await new Promise((r) => setTimeout(r, 2));
      const owner = this.owners.get(ownerId)!;
      if (owner.owned_team_id) {
        return { status: 409 as const, error: "Already owns a team" };
      }
      const teamId = `team-${ownerId}-${Math.random()}`;
      this.teams.set(teamId, { id: teamId, owner_user_id: ownerId });
      owner.owned_team_id = teamId;
      return { status: 201 as const, teamId };
    });
  }

  reserveCredits(projectId: string, credits: number, now = new Date()) {
    return this.runTransaction(async () => {
      await new Promise((r) => setTimeout(r, 2));
      const proj = this.projects.get(projectId)!;
      if (proj.charged_at) return { charged: 0, alreadyCharged: true };

      const billingOwnerId = proj.team_id
        ? this.teams.get(proj.team_id)!.owner_user_id
        : proj.user_id;
      const owner = this.owners.get(billingOwnerId)!;
      const periodKey = resolveCreditPeriodKey(
        {
          ...owner,
          bachs_subscription_id:
            owner.subscription_status === "active" ? "sub_1" : null,
        },
        now,
      );
      const key = creditCounterKey({
        kind: "owner",
        ownerUserId: billingOwnerId,
        periodKey,
      });
      const used = this.counters.get(key) ?? 0;
      const check = evaluateCreditCheck({
        planTier: owner.plan_tier,
        extraSeats: owner.extra_seats,
        usedCreditsInPeriod: used,
        requiredCredits: credits,
        alreadyCharged: false,
      });
      if (!check.allowed) throw new Error(check.reason || "Insufficient credits");

      this.counters.set(key, used + check.chargeAmount);
      proj.charged = check.chargeAmount;
      proj.charged_at = now.toISOString();
      proj.billing_owner_id = billingOwnerId;
      proj.period_key = periodKey;
      return { charged: check.chargeAmount, alreadyCharged: false };
    });
  }

  refundProject(projectId: string) {
    return this.runTransaction(() => {
      const proj = this.projects.get(projectId)!;
      if (!proj.charged_at || proj.charged <= 0 || !proj.billing_owner_id || !proj.period_key) {
        return { refunded: 0 };
      }
      const key = creditCounterKey({
        kind: "owner",
        ownerUserId: proj.billing_owner_id,
        periodKey: proj.period_key,
      });
      const used = this.counters.get(key) ?? 0;
      const refund = proj.charged;
      this.counters.set(key, Math.max(0, used - refund));
      proj.charged = 0;
      proj.charged_at = null;
      proj.billing_owner_id = null;
      proj.period_key = null;
      return { refunded: refund };
    });
  }
}

describe("Unified Owner Credit Pool & Anti-Abuse Rules", () => {
  it("keeps exact remaining balance (550 -> 550) when creating a team on Pro (600) and Starter (300)", async () => {
    const sim = new UnifiedCreditSimulator();
    const now = new Date("2026-12-30T12:00:00.000Z");

    sim.owners.set("pro-owner", {
      id: "pro-owner",
      email: "pro@example.com",
      plan_tier: "pro",
      subscription_status: "active",
      current_period_end: "2027-01-28T00:00:00.000Z",
      extra_seats: 0,
      owned_team_id: null,
    });
    sim.projects.set("p1", {
      id: "p1",
      user_id: "pro-owner",
      team_id: null,
      charged: 0,
      charged_at: null,
      billing_owner_id: null,
      period_key: null,
      ready_reprocess_count: 0,
    });
    await sim.reserveCredits("p1", 50, now);
    assert.equal(sim.getOwnerRemaining("pro-owner", now), 550);

    // Create team -> balance MUST stay 550, never reset to 600
    const teamRes = await sim.createTeam("pro-owner");
    assert.equal(teamRes.status, 201);
    assert.equal(sim.getOwnerRemaining("pro-owner", now), 550);

    // Starter (300) obeys the exact same one-pool rule
    sim.owners.set("starter-owner", {
      id: "starter-owner",
      email: "starter@example.com",
      plan_tier: "starter",
      subscription_status: "active",
      current_period_end: "2027-01-15T00:00:00.000Z",
      extra_seats: 0,
      owned_team_id: null,
    });
    sim.projects.set("s1", {
      id: "s1",
      user_id: "starter-owner",
      team_id: null,
      charged: 0,
      charged_at: null,
      billing_owner_id: null,
      period_key: null,
      ready_reprocess_count: 0,
    });
    await sim.reserveCredits("s1", 40, now);
    assert.equal(sim.getOwnerRemaining("starter-owner", now), 260);
    await sim.createTeam("starter-owner");
    assert.equal(sim.getOwnerRemaining("starter-owner", now), 260);
  });

  it("deducts owner personal, owner team, and member team projects from one counter, while member personal uses member's own plan", async () => {
    const sim = new UnifiedCreditSimulator();
    const now = new Date("2026-12-30T12:00:00.000Z");

    sim.owners.set("owner", {
      id: "owner",
      email: "owner@example.com",
      plan_tier: "pro",
      subscription_status: "active",
      current_period_end: "2027-01-28T00:00:00.000Z",
      extra_seats: 0,
      owned_team_id: null,
    });
    sim.owners.set("member", {
      id: "member",
      email: "member@example.com",
      plan_tier: "free",
      subscription_status: "inactive",
      current_period_end: null,
      extra_seats: 0,
      owned_team_id: null,
    });
    const t = await sim.createTeam("owner");
    assert.equal(t.status, 201);

    // Owner personal (20) + Owner team (30) + Member team (50) = 100 from owner's 600
    sim.projects.set("op", { id: "op", user_id: "owner", team_id: null, charged: 0, charged_at: null, billing_owner_id: null, period_key: null, ready_reprocess_count: 0 });
    sim.projects.set("ot", { id: "ot", user_id: "owner", team_id: t.teamId, charged: 0, charged_at: null, billing_owner_id: null, period_key: null, ready_reprocess_count: 0 });
    sim.projects.set("mt", { id: "mt", user_id: "member", team_id: t.teamId, charged: 0, charged_at: null, billing_owner_id: null, period_key: null, ready_reprocess_count: 0 });
    // Member personal (10) -> deducts from member's own Free 30, NOT owner's 600
    sim.projects.set("mp", { id: "mp", user_id: "member", team_id: null, charged: 0, charged_at: null, billing_owner_id: null, period_key: null, ready_reprocess_count: 0 });

    await Promise.all([
      sim.reserveCredits("op", 20, now),
      sim.reserveCredits("ot", 30, now),
      sim.reserveCredits("mt", 50, now),
      sim.reserveCredits("mp", 10, now),
    ]);

    assert.equal(sim.getOwnerRemaining("owner", now), 500);
    assert.equal(sim.getOwnerRemaining("member", now), 20);
  });

  it("enforces one team per owner even on simultaneous requests", async () => {
    const sim = new UnifiedCreditSimulator();
    sim.owners.set("owner", {
      id: "owner",
      email: "owner@example.com",
      plan_tier: "pro",
      subscription_status: "active",
      current_period_end: "2027-01-28T00:00:00.000Z",
      extra_seats: 0,
      owned_team_id: null,
    });
    const [r1, r2] = await Promise.all([
      sim.createTeam("owner"),
      sim.createTeam("owner"),
    ]);
    assert.deepEqual([r1.status, r2.status].sort(), [201, 409]);
  });

  it("resets paid credits on subscription period renewal (not calendar month), while Free stays calendar month", () => {
    const dec30 = new Date("2026-12-30T12:00:00.000Z");
    const jan02 = new Date("2027-01-02T12:00:00.000Z");

    const paidUser = {
      email: "paid@example.com",
      plan_tier: "pro",
      subscription_status: "active",
      bachs_subscription_id: "sub_abc",
      current_period_end: "2027-01-15T00:00:00.000Z",
    };
    // Crossing calendar month Dec -> Jan does NOT reset paid subscription period
    assert.equal(resolveCreditPeriodKey(paidUser, dec30), "sub_2027-01-15");
    assert.equal(resolveCreditPeriodKey(paidUser, jan02), "sub_2027-01-15");

    // Renewal updates current_period_end -> new period key!
    const renewedUser = { ...paidUser, current_period_end: "2027-02-15T00:00:00.000Z" };
    assert.equal(resolveCreditPeriodKey(renewedUser, jan02), "sub_2027-02-15");

    // Free user stays calendar month
    const freeUser = { email: "free@example.com", plan_tier: "free", subscription_status: "inactive" };
    assert.equal(resolveCreditPeriodKey(freeUser, dec30), "2026-12");
    assert.equal(resolveCreditPeriodKey(freeUser, jan02), "2027-01");
  });

  it("refunds go back to the exact owner and period charged, only once", async () => {
    const sim = new UnifiedCreditSimulator();
    const now = new Date("2026-12-30T12:00:00.000Z");
    sim.owners.set("owner", {
      id: "owner",
      email: "owner@example.com",
      plan_tier: "pro",
      subscription_status: "active",
      current_period_end: "2027-01-28T00:00:00.000Z",
      extra_seats: 0,
      owned_team_id: null,
    });
    sim.projects.set("p1", {
      id: "p1",
      user_id: "owner",
      team_id: null,
      charged: 0,
      charged_at: null,
      billing_owner_id: null,
      period_key: null,
      ready_reprocess_count: 0,
    });

    await sim.reserveCredits("p1", 80, now);
    assert.equal(sim.getOwnerRemaining("owner", now), 520);

    // First refund restores 80 -> 600
    const r1 = await sim.refundProject("p1");
    assert.equal(r1.refunded, 80);
    assert.equal(sim.getOwnerRemaining("owner", now), 600);

    // Second refund is a no-op (only once!)
    const r2 = await sim.refundProject("p1");
    assert.equal(r2.refunded, 0);
    assert.equal(sim.getOwnerRemaining("owner", now), 600);
  });
});

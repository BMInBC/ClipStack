import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  bumpClipFieldVersions,
  calculateVideoCredits,
  checkClipFieldVersionConflict,
  CLIP_CONFLICT_MESSAGE,
  evaluateCreditCheck,
  evaluateSeatCap,
  getClipPatchDomains,
  getEffectiveMonthlyCredits,
  getEffectiveSeatCap,
  PLAN_CONFIG,
  type ClipSegment,
  type PlanTier,
  type TeamRole,
} from "@clipstack/shared";

interface TestTeam {
  id: string;
  owner_user_id: string;
  plan_tier: PlanTier;
  extra_seats: number;
}

interface TestMember {
  id: string;
  team_id: string;
  user_id: string;
  email: string;
  role: TeamRole;
  monthly_credit_cap: number | null;
}

interface TestInvite {
  token: string;
  team_id: string;
  email: string;
  role: TeamRole;
  status: "pending" | "accepted";
}

interface TestProject {
  id: string;
  user_id: string;
  team_id: string | null;
  duration_sec: number;
  analysis_credits_charged: number;
  analysis_charged_at: string | null;
}

interface TestClip {
  id: string;
  project_id: string;
  title: string;
  caption_preset: string;
  segments: ClipSegment[];
  field_versions: Record<string, number>;
}

class InMemoryTransactionalDb {
  teams = new Map<string, TestTeam>();
  members = new Map<string, TestMember>();
  invites = new Map<string, TestInvite>();
  projects = new Map<string, TestProject>();
  clips = new Map<string, TestClip>();
  poolUsed = new Map<string, number>();
  memberUsed = new Map<string, number>();

  private txChain: Promise<unknown> = Promise.resolve();

  runTransaction<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.txChain.then(() => fn());
    this.txChain = next.catch(() => {});
    return next;
  }

  /** Mirrors transactional POST /api/team/invites */
  createInvite(teamId: string, email: string, role: TeamRole) {
    return this.runTransaction(async () => {
      await new Promise((r) => setTimeout(r, 2));
      const team = this.teams.get(teamId);
      if (!team) return { status: 404, error: "Team not found" };

      const normalized = email.trim().toLowerCase();
      const teamMembers = Array.from(this.members.values()).filter(
        (m) => m.team_id === teamId,
      );
      const pendingInvites = Array.from(this.invites.values()).filter(
        (i) => i.team_id === teamId && i.status === "pending",
      );

      if (teamMembers.some((m) => m.email.toLowerCase() === normalized)) {
        return { status: 409, error: "Already a member" };
      }
      if (pendingInvites.some((i) => i.email.toLowerCase() === normalized)) {
        return { status: 409, error: "Duplicate pending invite" };
      }

      const seatCheck = evaluateSeatCap({
        planTier: team.plan_tier,
        extraSeats: team.extra_seats,
        currentSeatsUsed: teamMembers.length + pendingInvites.length,
      });
      if (!seatCheck.allowed) {
        return { status: 403, error: seatCheck.reason || "Seat cap reached" };
      }

      const token = `tok-${normalized}-${Date.now()}-${Math.random()}`;
      this.invites.set(token, {
        token,
        team_id: teamId,
        email: normalized,
        role,
        status: "pending",
      });
      return { status: 201, token };
    });
  }

  /** Mirrors transactional POST /api/team/invites/accept */
  acceptInvite(userId: string, email: string, token: string) {
    return this.runTransaction(async () => {
      await new Promise((r) => setTimeout(r, 2));
      const inv = this.invites.get(token);
      if (!inv || inv.status !== "pending") {
        return { status: 404, error: "Invite not found or no longer pending" };
      }
      if (inv.email.toLowerCase() !== email.toLowerCase()) {
        return { status: 403, error: "Invite belongs to a different email" };
      }
      const team = this.teams.get(inv.team_id);
      if (!team) return { status: 404, error: "Team not found" };

      const teamMembers = Array.from(this.members.values()).filter(
        (m) => m.team_id === team.id,
      );
      const seatCheck = evaluateSeatCap({
        planTier: team.plan_tier,
        extraSeats: team.extra_seats,
        currentSeatsUsed: teamMembers.length,
      });
      if (!seatCheck.allowed) {
        return { status: 403, error: seatCheck.reason || "Seat cap reached" };
      }

      const id = `mem-${userId}`;
      this.members.set(id, {
        id,
        team_id: team.id,
        user_id: userId,
        email,
        role: inv.role,
        monthly_credit_cap: null,
      });
      inv.status = "accepted";
      return { status: 200, teamId: team.id, role: inv.role };
    });
  }

  /** Mirrors transactional checkAndChargeProjectAnalysisCredits */
  chargeAnalysisCredits(projectId: string) {
    return this.runTransaction(async () => {
      await new Promise((r) => setTimeout(r, 2));
      const proj = this.projects.get(projectId);
      if (!proj) throw new Error("Project not found");
      if (proj.analysis_charged_at) {
        return { charged: 0, alreadyCharged: true };
      }
      const team = proj.team_id ? this.teams.get(proj.team_id) : null;
      if (!team) throw new Error("Team not found");
      const member = Array.from(this.members.values()).find(
        (m) => m.team_id === team.id && m.user_id === proj.user_id,
      );

      const requiredCredits = calculateVideoCredits(proj.duration_sec);
      const poolKey = `team:${team.id}`;
      const memKey = `team:${team.id}:${proj.user_id}`;
      const usedPool = this.poolUsed.get(poolKey) ?? 0;
      const usedMember = this.memberUsed.get(memKey) ?? 0;

      const check = evaluateCreditCheck({
        planTier: team.plan_tier,
        extraSeats: team.extra_seats,
        usedCreditsInPeriod: usedPool,
        requiredCredits,
        alreadyCharged: false,
        memberMonthlyCap: member?.monthly_credit_cap ?? null,
        memberUsedInPeriod: usedMember,
      });
      if (!check.allowed) {
        throw new Error(check.reason || "Insufficient credits");
      }

      proj.analysis_credits_charged = check.chargeAmount;
      proj.analysis_charged_at = new Date().toISOString();
      this.poolUsed.set(poolKey, usedPool + check.chargeAmount);
      this.memberUsed.set(memKey, usedMember + check.chargeAmount);
      return { charged: check.chargeAmount, alreadyCharged: false };
    });
  }

  /** Mirrors updated resolveProjectAccess (workspace.ts) */
  resolveProjectAccess(userId: string, projectId: string): TeamRole | null {
    const proj = this.projects.get(projectId);
    if (!proj) return null;
    if (proj.team_id) {
      const member = Array.from(this.members.values()).find(
        (m) => m.team_id === proj.team_id && m.user_id === userId,
      );
      return member ? member.role : null;
    }
    return proj.user_id === userId ? "owner" : null;
  }

  /** Mirrors updated GET /api/projects listing filter */
  listVisibleProjects(userId: string): string[] {
    const activeTeamIds = new Set(
      Array.from(this.members.values())
        .filter((m) => m.user_id === userId)
        .map((m) => m.team_id),
    );
    return Array.from(this.projects.values())
      .filter((p) => {
        if (p.team_id) return activeTeamIds.has(p.team_id);
        return p.user_id === userId;
      })
      .map((p) => p.id);
  }

  /** Mirrors updated transactional PATCH /api/clips/[id] */
  patchClip(
    clipId: string,
    patch: {
      title?: string;
      caption_preset?: string;
      segments?: ClipSegment[];
      expected_field_versions?: Record<string, number>;
    },
  ) {
    return this.runTransaction(async () => {
      await new Promise((r) => setTimeout(r, 2));
      const latest = this.clips.get(clipId);
      if (!latest) return { status: 404 as const, error: "Clip not found" };

      const touched = getClipPatchDomains(patch);
      const conflict = checkClipFieldVersionConflict(
        latest.field_versions,
        patch.expected_field_versions,
        touched,
      );
      if (conflict.conflict) {
        return {
          status: 409 as const,
          code: "CLIP_CONFLICT",
          error: CLIP_CONFLICT_MESSAGE,
          conflictingFields: conflict.conflictingFields,
        };
      }

      const next: TestClip = {
        ...latest,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.caption_preset !== undefined
          ? { caption_preset: patch.caption_preset }
          : {}),
        ...(patch.segments !== undefined ? { segments: patch.segments } : {}),
        field_versions: bumpClipFieldVersions(latest.field_versions, touched),
      };
      this.clips.set(clipId, next);
      return { status: 200 as const, clip: next };
    });
  }
}

describe("5-Seat Concurrency, Removed Member Revocation, Transactional Invites & Clip Merge", () => {
  it("1a. Enforces 5-seat Pro cap on simultaneous invite acceptance (5 succeed, 6th rejected)", async () => {
    const db = new InMemoryTransactionalDb();
    assert.equal(getEffectiveSeatCap("pro", 0), 5);
    assert.equal(PLAN_CONFIG.pro.baseSeats, 5);

    db.teams.set("team-A", {
      id: "team-A",
      owner_user_id: "user-1",
      plan_tier: "pro",
      extra_seats: 0,
    });
    db.members.set("mem-user-1", {
      id: "mem-user-1",
      team_id: "team-A",
      user_id: "user-1",
      email: "owner@test.local",
      role: "owner",
      monthly_credit_cap: null,
    });

    for (const n of [2, 3, 4]) {
      db.invites.set(`tok-${n}`, {
        token: `tok-${n}`,
        team_id: "team-A",
        email: `member${n}@test.local`,
        role: "editor",
        status: "pending",
      });
      const res = await db.acceptInvite(`user-${n}`, `member${n}@test.local`, `tok-${n}`);
      assert.equal(res.status, 200);
    }

    db.invites.set("tok-5", {
      token: "tok-5",
      team_id: "team-A",
      email: "member5@test.local",
      role: "editor",
      status: "pending",
    });
    db.invites.set("tok-6", {
      token: "tok-6",
      team_id: "team-A",
      email: "member6@test.local",
      role: "editor",
      status: "pending",
    });

    const [res5, res6] = await Promise.all([
      db.acceptInvite("user-5", "member5@test.local", "tok-5"),
      db.acceptInvite("user-6", "member6@test.local", "tok-6"),
    ]);

    assert.deepEqual([res5.status, res6.status].sort(), [200, 403]);
    assert.equal(
      Array.from(db.members.values()).filter((m) => m.team_id === "team-A").length,
      5,
    );
  });

  it("1b. Enforces 5-seat cap transactionally on simultaneous invite creation (pending invites cannot exceed 5)", async () => {
    const db = new InMemoryTransactionalDb();
    db.teams.set("team-A", {
      id: "team-A",
      owner_user_id: "user-1",
      plan_tier: "pro",
      extra_seats: 0,
    });
    for (const n of [1, 2, 3, 4]) {
      db.members.set(`mem-user-${n}`, {
        id: `mem-user-${n}`,
        team_id: "team-A",
        user_id: `user-${n}`,
        email: `member${n}@test.local`,
        role: n === 1 ? "owner" : "editor",
        monthly_credit_cap: null,
      });
    }

    // Only 1 seat remains; owner sends 2 invites simultaneously
    const [inv5, inv6] = await Promise.all([
      db.createInvite("team-A", "member5@test.local", "editor"),
      db.createInvite("team-A", "member6@test.local", "editor"),
    ]);

    assert.deepEqual([inv5.status, inv6.status].sort(), [201, 403]);
    const pendingCount = Array.from(db.invites.values()).filter(
      (i) => i.team_id === "team-A" && i.status === "pending",
    ).length;
    assert.equal(pendingCount, 1);
  });

  it("2. Deducts shared 600-credit Pro pool atomically when all 5 accounts start jobs at once", async () => {
    const db = new InMemoryTransactionalDb();
    assert.equal(getEffectiveMonthlyCredits("pro", 0), 600);

    db.teams.set("team-A", {
      id: "team-A",
      owner_user_id: "user-1",
      plan_tier: "pro",
      extra_seats: 0,
    });

    for (const n of [1, 2, 3, 4, 5]) {
      db.members.set(`mem-user-${n}`, {
        id: `mem-user-${n}`,
        team_id: "team-A",
        user_id: `user-${n}`,
        email: `member${n}@test.local`,
        role: n === 1 ? "owner" : "editor",
        monthly_credit_cap: null,
      });
      db.projects.set(`proj-${n}`, {
        id: `proj-${n}`,
        user_id: `user-${n}`,
        team_id: "team-A",
        duration_sec: 150 * 60,
        analysis_credits_charged: 0,
        analysis_charged_at: null,
      });
    }

    const results = await Promise.allSettled(
      [1, 2, 3, 4, 5].map((n) => db.chargeAnalysisCredits(`proj-${n}`)),
    );
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 4);
    assert.equal(results.filter((r) => r.status === "rejected").length, 1);
    assert.equal(db.poolUsed.get("team:team-A"), 600);

    const retryCharge = await db.chargeAnalysisCredits("proj-1");
    assert.equal(retryCharge.charged, 0);
    assert.equal(retryCharge.alreadyCharged, true);
  });

  it("3. Removed member loses ALL access to team projects (including ones they uploaded) while personal projects stay theirs", () => {
    const db = new InMemoryTransactionalDb();
    db.teams.set("team-A", { id: "team-A", owner_user_id: "user-1", plan_tier: "pro", extra_seats: 0 });
    db.teams.set("team-B", { id: "team-B", owner_user_id: "outsider-1", plan_tier: "pro", extra_seats: 0 });

    db.members.set("mem-1", { id: "mem-1", team_id: "team-A", user_id: "user-1", email: "u1@test", role: "owner", monthly_credit_cap: null });
    db.members.set("mem-2", { id: "mem-2", team_id: "team-A", user_id: "user-2", email: "u2@test", role: "editor", monthly_credit_cap: null });
    db.members.set("mem-b", { id: "mem-b", team_id: "team-B", user_id: "outsider-1", email: "b1@test", role: "owner", monthly_credit_cap: null });

    db.projects.set("proj-team-owner", { id: "proj-team-owner", user_id: "user-1", team_id: "team-A", duration_sec: 60, analysis_credits_charged: 0, analysis_charged_at: null });
    db.projects.set("proj-team-by-user2", { id: "proj-team-by-user2", user_id: "user-2", team_id: "team-A", duration_sec: 60, analysis_credits_charged: 0, analysis_charged_at: null });
    db.projects.set("proj-personal-user2", { id: "proj-personal-user2", user_id: "user-2", team_id: null, duration_sec: 60, analysis_credits_charged: 0, analysis_charged_at: null });

    // Before removal
    assert.equal(db.resolveProjectAccess("outsider-1", "proj-team-owner"), null);
    assert.equal(db.resolveProjectAccess("user-2", "proj-team-by-user2"), "editor");
    assert.deepEqual(
      db.listVisibleProjects("user-2").sort(),
      ["proj-personal-user2", "proj-team-by-user2", "proj-team-owner"],
    );

    // Remove user-2 from team-A
    db.members.delete("mem-2");

    // Team projects (even the one user-2 uploaded) are revoked completely
    assert.equal(db.resolveProjectAccess("user-2", "proj-team-owner"), null);
    assert.equal(db.resolveProjectAccess("user-2", "proj-team-by-user2"), null);
    // Personal project stays theirs
    assert.equal(db.resolveProjectAccess("user-2", "proj-personal-user2"), "owner");
    assert.deepEqual(db.listVisibleProjects("user-2"), ["proj-personal-user2"]);
  });

  it("4a. Merges concurrent edits to different fields of the same clip in a transaction", async () => {
    const db = new InMemoryTransactionalDb();
    db.clips.set("clip-1", {
      id: "clip-1",
      project_id: "proj-1",
      title: "Original Title",
      caption_preset: "karaoke_lime",
      segments: [{ start_sec: 10, end_sec: 25 }],
      field_versions: {},
    });

    // Both members loaded the clip at field_versions = {}
    const [resA, resB] = await Promise.all([
      db.patchClip("clip-1", {
        caption_preset: "viral_pop",
        expected_field_versions: {},
      }),
      db.patchClip("clip-1", {
        title: "Updated Title",
        expected_field_versions: {},
      }),
    ]);

    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);
    const finalClip = db.clips.get("clip-1")!;
    assert.equal(finalClip.title, "Updated Title");
    assert.equal(finalClip.caption_preset, "viral_pop");
    assert.deepEqual(finalClip.field_versions, { captions: 1, title: 1 });
  });

  it("4b. Rejects concurrent edits to the SAME field (including segments) with 409 and preserves the first edit", async () => {
    const db = new InMemoryTransactionalDb();
    db.clips.set("clip-1", {
      id: "clip-1",
      project_id: "proj-1",
      title: "Original Title",
      caption_preset: "karaoke_lime",
      segments: [{ start_sec: 10, end_sec: 25 }],
      field_versions: { segments: 1 },
    });

    // Both members loaded the clip at segments version 1 and trim segments concurrently
    const [resA, resB] = await Promise.all([
      db.patchClip("clip-1", {
        segments: [{ start_sec: 12, end_sec: 24 }],
        expected_field_versions: { segments: 1 },
      }),
      db.patchClip("clip-1", {
        segments: [{ start_sec: 8, end_sec: 28 }],
        expected_field_versions: { segments: 1 },
      }),
    ]);

    assert.equal(resA.status, 200);
    assert.equal(resB.status, 409);
    if (resB.status === 409) {
      assert.equal(resB.error, "This clip was changed by someone else");
      assert.deepEqual(resB.conflictingFields, ["segments"]);
    }
    // First edit was preserved and not overwritten
    assert.deepEqual(db.clips.get("clip-1")!.segments, [
      { start_sec: 12, end_sec: 24 },
    ]);
  });
});

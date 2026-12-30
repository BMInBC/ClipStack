import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { COLLECTIONS } from "@clipstack/shared/firestore";
import { installInMemoryFirestore } from "./mock-firestore.js";
import { processCleanupExpiredMediaJob } from "../src/processors/cleanup-media.js";

describe("Cleanup media job protects paid and downgraded users", () => {
  it("never deletes projects or exports for lapsed, downgraded, past-due, cancelled, or manual-grant users (dryRun)", async () => {
    const fs = installInMemoryFirestore();
    const oldDate = "2026-01-01T00:00:00.000Z";

    // 1. Free-only user (never paid) -> eligible for cleanup scan
    fs.seedDoc(COLLECTIONS.users, "u_free", {
      id: "u_free",
      email: "free@example.com",
      plan_tier: "free",
      subscription_status: "inactive",
    });
    fs.seedDoc(COLLECTIONS.projects, "p_free", {
      id: "p_free",
      user_id: "u_free",
      title: "Free Project",
      status: "completed",
      source_r2_key: "src/free.mp4",
      created_at: oldDate,
    });

    // 2. Downgraded user whose project predates downgrade -> PROTECTED
    fs.seedDoc(COLLECTIONS.users, "u_downgraded", {
      id: "u_downgraded",
      email: "expro@example.com",
      plan_tier: "free",
      subscription_status: "expired",
      had_paid_plan: true,
      downgraded_from_paid_at: "2026-06-01T00:00:00.000Z",
    });
    fs.seedDoc(COLLECTIONS.projects, "p_downgraded", {
      id: "p_downgraded",
      user_id: "u_downgraded",
      title: "Ex-Pro Project",
      status: "completed",
      source_r2_key: "src/expro.mp4",
      created_at: oldDate,
    });

    // 3. Lapsed paid user (active in DB, expired period end, no downgrade written yet) -> PROTECTED via prior paid history
    fs.seedDoc(COLLECTIONS.users, "u_lapsed", {
      id: "u_lapsed",
      email: "lapsed@example.com",
      plan_tier: "pro",
      subscription_status: "active",
      current_period_end: "2026-02-01T00:00:00.000Z",
      bachs_subscription_id: "sub_lapsed",
      had_paid_plan: true,
    });
    fs.seedDoc(COLLECTIONS.projects, "p_lapsed", {
      id: "p_lapsed",
      user_id: "u_lapsed",
      title: "Lapsed Pro Project",
      status: "completed",
      source_r2_key: "src/lapsed.mp4",
      created_at: oldDate,
    });

    // 4. Legacy downgraded user with no had_paid_plan flag but billingEvents history -> PROTECTED
    fs.seedDoc(COLLECTIONS.users, "u_legacy_paid", {
      id: "u_legacy_paid",
      email: "legacypaid@example.com",
      plan_tier: "free",
      subscription_status: "cancelled",
    });
    fs.seedDoc(COLLECTIONS.billingEvents, "ev_legacy_1", {
      id: "ev_legacy_1",
      user_id: "u_legacy_paid",
      plan_tier: "starter",
      event_type: "checkout.completed",
      created_at: "2025-12-01T00:00:00.000Z",
    });
    fs.seedDoc(COLLECTIONS.projects, "p_legacy_paid", {
      id: "p_legacy_paid",
      user_id: "u_legacy_paid",
      title: "Legacy Paid Project",
      status: "completed",
      source_r2_key: "src/legacy.mp4",
      created_at: oldDate,
    });

    // 5. Manual grant user -> PROTECTED
    fs.seedDoc(COLLECTIONS.users, "u_manual", {
      id: "u_manual",
      email: "vip@example.com",
      plan_tier: "pro",
      subscription_status: "inactive",
    });
    fs.seedDoc(COLLECTIONS.projects, "p_manual", {
      id: "p_manual",
      user_id: "u_manual",
      title: "VIP Manual Project",
      status: "completed",
      source_r2_key: "src/vip.mp4",
      created_at: oldDate,
    });

    const result = await processCleanupExpiredMediaJob({
      retentionDays: 30,
      dryRun: true,
    });

    // Only p_free should be scanned/eligible; all paid/downgraded/lapsed/legacy/manual projects are protected!
    assert.equal(result.scannedProjects, 1);
    assert.equal(result.purgedProjects, 0);
  });
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  EXTRA_SEAT_CONFIG,
  getEffectiveMonthlyCredits,
  getEffectiveSeatCap,
  PLAN_CONFIG,
  type PlanTier,
} from "@clipstack/shared";

const REPO_ROOT = path.resolve(process.cwd(), "../..");

function readRepoFile(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

describe("App-Wide Plan, Credits, Seat & Copy Consistency Guard", () => {
  it("keeps PLAN_CONFIG limits, prices, seats, and resolutions internally consistent", () => {
    const tiers: PlanTier[] = ["free", "starter", "pro"];
    for (const tier of tiers) {
      const cfg = PLAN_CONFIG[tier];
      assert.equal(getEffectiveMonthlyCredits(tier, 0), cfg.monthlyCredits);
      assert.equal(getEffectiveSeatCap(tier, 0), cfg.baseSeats);
      assert.equal(
        getEffectiveMonthlyCredits(tier, 2),
        cfg.monthlyCredits + 2 * EXTRA_SEAT_CONFIG.monthlyCredits,
      );
      assert.equal(
        getEffectiveSeatCap(tier, 2),
        cfg.baseSeats + 2 * EXTRA_SEAT_CONFIG.seats,
      );
      assert.ok(
        cfg.allowedResolutions.includes(cfg.maxExportResolution),
        `${tier} maxExportResolution must be in allowedResolutions`,
      );
      assert.ok(cfg.maxImportFileSizeBytes > 0);
    }
    assert.equal(PLAN_CONFIG.free.maxImportFileSizeBytes, 1 * 1024 * 1024 * 1024);
    assert.equal(PLAN_CONFIG.starter.maxImportFileSizeBytes, 4 * 1024 * 1024 * 1024);
    assert.equal(PLAN_CONFIG.pro.maxImportFileSizeBytes, 10 * 1024 * 1024 * 1024);
  });

  it("ensures Billing, Session, Projects, and Brand Kit APIs never leak team owner plan into Personal scope", () => {
    const sessionRoute = readRepoFile("apps/web/src/app/api/auth/session/route.ts");
    assert.match(sessionRoute, /getUserWorkspaceSummaries/);

    const projectsRoute = readRepoFile("apps/web/src/app/api/projects/route.ts");
    assert.match(projectsRoute, /getUserWorkspaceSummaries/);

    const billingStatusRoute = readRepoFile("apps/web/src/app/api/billing/status/route.ts");
    assert.match(billingStatusRoute, /getUserWorkspaceSummaries/);
    assert.match(billingStatusRoute, /const summary = workspaces\.personal/);

    const brandKitRoute = readRepoFile("apps/web/src/app/api/brand-kit/route.ts");
    assert.match(brandKitRoute, /scopeParam === "team"/);
  });

  it("prevents hard-coded drift in Landing, Billing, Dashboard, Team, and Export copy", () => {
    const landing = readRepoFile("apps/web/src/components/LandingPageClient.tsx");
    assert.doesNotMatch(landing, /1080p, commercial use, Brand Kits, 2 seats/);
    assert.doesNotMatch(landing, /4K export and moving-subject tracking\. 5 seats/);
    assert.doesNotMatch(landing, /extra seat\)/i);

    const billing = readRepoFile("apps/web/src/app/billing/page.tsx");
    assert.doesNotMatch(billing, /extra seat w\//i);

    const dashboard = readRepoFile("apps/web/src/app/dashboard/page.tsx");
    assert.doesNotMatch(dashboard, /10 MiB S3 parallel/i);
    assert.match(dashboard, /maxImportFileSizeBytes/);
    assert.match(dashboard, /refreshSession\(\)/);

    const teamPage = readRepoFile("apps/web/src/app/team/page.tsx");
    assert.doesNotMatch(teamPage, /Extra seats add \+1 seat/);
    assert.match(teamPage, /Promise\.all\(\[loadTeam\(\), refreshSession\(\)\]\)/);

    const renderRoute = readRepoFile("apps/web/src/app/api/clips/[id]/render/route.ts");
    assert.doesNotMatch(renderRoute, /after 30 days on the Free plan/);
  });
});

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { evaluateProjectStuckStatus } from "../src/lib/admin-utils.js";

function collectRouteFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      results.push(...collectRouteFiles(full));
    } else if (entry === "route.ts") {
      results.push(full);
    }
  }
  return results;
}

describe("Admin stuck-project detection", () => {
  const nowMs = Date.parse("2026-12-30T12:00:00.000Z");
  const agoMin = (min: number) => new Date(nowMs - min * 60_000).toISOString();

  it("flags processing projects exceeding their stage threshold", () => {
    assert.equal(
      evaluateProjectStuckStatus({
        status: "analyzing",
        stageStartedAt: agoMin(25),
        nowMs,
      }).isStuck,
      true,
    );
    assert.equal(
      evaluateProjectStuckStatus({
        status: "analyzing",
        stageStartedAt: agoMin(10),
        nowMs,
      }).isStuck,
      false,
    );
    assert.equal(
      evaluateProjectStuckStatus({
        status: "transcribing",
        updatedAt: agoMin(30),
        nowMs,
      }).isStuck,
      true,
    );
    assert.equal(
      evaluateProjectStuckStatus({
        status: "ingesting",
        stageStartedAt: agoMin(35),
        nowMs,
      }).isStuck,
      true,
    );
    assert.equal(
      evaluateProjectStuckStatus({
        status: "uploading",
        createdAt: agoMin(70),
        nowMs,
      }).isStuck,
      true,
    );
    assert.equal(
      evaluateProjectStuckStatus({
        status: "ready",
        createdAt: agoMin(500),
        nowMs,
      }).isStuck,
      false,
    );
    assert.equal(
      evaluateProjectStuckStatus({
        status: "failed",
        updatedAt: agoMin(500),
        nowMs,
      }).isStuck,
      false,
    );
  });
});

describe("Admin server-side authorization guards", () => {
  it("verifies every admin API route calls requireAdminUser", () => {
    const apiAdminDir = path.resolve(
      process.cwd(),
      "apps/web/src/app/api/admin",
    );
    const routes = collectRouteFiles(apiAdminDir);
    assert.ok(routes.length >= 8, `Expected >= 8 admin routes, found ${routes.length}`);
    for (const file of routes) {
      const src = readFileSync(file, "utf8");
      assert.match(
        src,
        /requireAdminUser\s*\(\s*request\s*\)/,
        `Missing requireAdminUser(request) guard in ${file}`,
      );
    }
  });

  it("verifies admin layout rejects non-admins on the server", () => {
    const layoutPath = path.resolve(
      process.cwd(),
      "apps/web/src/app/admin/layout.tsx",
    );
    const src = readFileSync(layoutPath, "utf8");
    assert.doesNotMatch(src, /^["']use client["']/);
    assert.match(src, /resolveAuthenticatedSession\s*\(/);
    assert.match(src, /isAdminEmail\s*\(/);
  });
});

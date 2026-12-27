import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ProjectSseEvent } from "@clipstack/shared";
import { isActivePipelineRun, markProjectReady } from "../src/progress.js";
import {
  failStalledProject,
  sweepStalledProjects,
  type QueueJobLike,
} from "../src/watchdog.js";

interface FakeProject {
  id: string;
  status: string;
  pipeline_run_id: string | null;
  progress_label: string | null;
  stale_ms: number;
  hasClips: boolean;
  chargedCredits: number;
}

function createWatchdogHarness(projects: FakeProject[]) {
  const byId = new Map(projects.map((p) => [p.id, { ...p }]));
  const published: ProjectSseEvent[] = [];
  const refundCalls: string[] = [];

  const query = async (sql: string, values: unknown[] = []) => {
    if (sql.includes("SELECT pipeline_run_id FROM projects")) {
      const p = byId.get(values[0] as string);
      return p
        ? { rowCount: 1, rows: [{ pipeline_run_id: p.pipeline_run_id }] }
        : { rowCount: 0, rows: [] };
    }

    if (sql.includes("SELECT id, status,") && sql.includes("stale_ms")) {
      const rows = [...byId.values()]
        .filter((p) =>
          ["ingesting", "transcribing", "analyzing"].includes(p.status),
        )
        .map((p) => ({
          id: p.id,
          status: p.status,
          stale_ms: p.stale_ms,
        }));
      return { rowCount: rows.length, rows };
    }

    if (sql.includes("SET status = 'failed'")) {
      const [id, expectedStatus, _message, fencedRunId] = values as [
        string,
        string,
        string,
        string,
      ];
      const p = byId.get(id);
      if (!p || p.status !== expectedStatus) {
        return { rowCount: 0, rows: [] };
      }
      p.status = "failed";
      p.pipeline_run_id = fencedRunId;
      p.progress_label = null;
      return { rowCount: 1, rows: [{ id }] };
    }

    if (sql.includes("SET status = 'ready'")) {
      const [_label, id, runId] = values as [string, string, string | null];
      const p = byId.get(id);
      if (!p) return { rowCount: 0, rows: [] };
      if (runId && p.pipeline_run_id && p.pipeline_run_id !== runId) {
        return { rowCount: 0, rows: [] };
      }
      p.status = "ready";
      return { rowCount: 1, rows: [{ id }] };
    }

    return { rowCount: 0, rows: [] };
  };

  const refund = async (projectId: string) => {
    refundCalls.push(projectId);
    const p = byId.get(projectId);
    if (!p) {
      return { refunded: 0, alreadyRefunded: false, reason: "not_found" as const };
    }
    if (p.hasClips) {
      return { refunded: 0, alreadyRefunded: false, reason: "has_clips" as const };
    }
    if (p.chargedCredits <= 0) {
      return {
        refunded: 0,
        alreadyRefunded: true,
        reason: "not_charged" as const,
      };
    }
    const amt = p.chargedCredits;
    p.chargedCredits = 0;
    return { refunded: amt, alreadyRefunded: false };
  };

  const publish = async (event: ProjectSseEvent) => {
    published.push(event);
  };

  return {
    byId,
    published,
    refundCalls,
    deps: { query, publish, refund },
  };
}

describe("watchdog analysis failure fencing and refunds", () => {
  it("fences off the stalled run so it cannot complete later, and refunds once", async () => {
    const harness = createWatchdogHarness([
      {
        id: "proj-stalled",
        status: "analyzing",
        pipeline_run_id: "run-1",
        progress_label: "Finding clips...",
        stale_ms: 20 * 60 * 1000,
        hasClips: false,
        chargedCredits: 12,
      },
    ]);

    const first = await failStalledProject(
      "proj-stalled",
      "analyzing",
      "stalled",
      harness.deps,
    );
    assert.equal(first.markedFailed, true);
    assert.equal(first.refunded, 12);
    assert.deepEqual(harness.refundCalls, ["proj-stalled"]);

    // Old run (and even a legacy job without runId) is fenced off from completing later
    assert.equal(
      await isActivePipelineRun("proj-stalled", "run-1", harness.deps),
      false,
    );
    assert.equal(
      await isActivePipelineRun("proj-stalled", undefined, harness.deps),
      false,
    );
    const lateReady = await markProjectReady(
      "proj-stalled",
      "All clips ready",
      { runId: "run-1" },
      harness.deps,
    );
    assert.equal(lateReady, false);
    assert.equal(harness.byId.get("proj-stalled")?.status, "failed");

    // Calling failStalledProject a second time does not re-fail or double-refund
    const second = await failStalledProject(
      "proj-stalled",
      "analyzing",
      "stalled again",
      harness.deps,
    );
    assert.equal(second.markedFailed, false);
    assert.equal(second.refunded, 0);
    assert.deepEqual(harness.refundCalls, ["proj-stalled"]);
  });

  it("never fails or refunds a job still retrying, one with clips, or a ready 'no clips found' project", async () => {
    const harness = createWatchdogHarness([
      {
        id: "proj-delayed-retry",
        status: "analyzing",
        pipeline_run_id: "run-retry-1",
        progress_label: "Retrying...",
        stale_ms: 20 * 60 * 1000,
        hasClips: false,
        chargedCredits: 10,
      },
      {
        id: "proj-active-retry-left",
        status: "analyzing",
        pipeline_run_id: "run-retry-2",
        progress_label: "Finding clips...",
        stale_ms: 20 * 60 * 1000,
        hasClips: false,
        chargedCredits: 10,
      },
      {
        id: "proj-with-clips",
        status: "analyzing",
        pipeline_run_id: "run-clips",
        progress_label: "Finding clips...",
        stale_ms: 20 * 60 * 1000,
        hasClips: true,
        chargedCredits: 10,
      },
      {
        id: "proj-no-clips-ready",
        status: "ready",
        pipeline_run_id: "run-empty",
        progress_label: "no clips found",
        stale_ms: 20 * 60 * 1000,
        hasClips: false,
        chargedCredits: 10,
      },
    ]);

    const delayedJobs: QueueJobLike[] = [
      { name: "analyze", data: { projectId: "proj-delayed-retry" } },
    ];
    const activeJobs: QueueJobLike[] = [
      {
        name: "analyze",
        data: { projectId: "proj-active-retry-left" },
        attemptsMade: 0,
        opts: { attempts: 2 },
      },
    ];

    const res = await sweepStalledProjects({
      ...harness.deps,
      getJobs: async () => delayedJobs,
      getActive: async () => activeJobs,
      activeJobStallMs: 15 * 60 * 1000,
      noJobStallMs: 5 * 60 * 1000,
    });

    // Retrying jobs were NOT marked failed and NOT refunded
    assert.equal(harness.byId.get("proj-delayed-retry")?.status, "analyzing");
    assert.equal(harness.byId.get("proj-delayed-retry")?.chargedCredits, 10);
    assert.equal(harness.byId.get("proj-active-retry-left")?.status, "analyzing");
    assert.equal(harness.byId.get("proj-active-retry-left")?.chargedCredits, 10);

    // Project with clips was marked failed (no queue job), but NOT refunded
    assert.deepEqual(res.failedProjects, ["proj-with-clips"]);
    assert.deepEqual(res.refundedProjects, []);
    assert.equal(harness.byId.get("proj-with-clips")?.chargedCredits, 10);

    // Successful "no clips found" project stayed ready and was NOT refunded
    assert.equal(harness.byId.get("proj-no-clips-ready")?.status, "ready");
    assert.equal(harness.byId.get("proj-no-clips-ready")?.chargedCredits, 10);
  });
});

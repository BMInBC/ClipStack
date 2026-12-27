import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ProjectSseEvent } from "@clipstack/shared";
import {
  createProgressReporter,
  isActivePipelineRun,
  markProjectFailed,
  markProjectReady,
  reportStageProgress,
} from "../src/progress.js";

function createFakeProjectStore(initialRunId: string | null) {
  let state = {
    id: "proj-1",
    status: "ingesting",
    progress_percent: 96 as number | null,
    progress_label: "Finalizing media prep..." as string | null,
    error_message: null as string | null,
    pipeline_run_id: initialRunId,
  };
  const published: ProjectSseEvent[] = [];

  const query = async (sql: string, values: unknown[] = []) => {
    if (sql.includes("SELECT pipeline_run_id FROM projects")) {
      return {
        rowCount: 1,
        rows: [{ pipeline_run_id: state.pipeline_run_id }],
      };
    }

    if (sql.includes("SET status = 'ready'")) {
      const [label, _id, runId] = values as [string, string, string | null];
      if (runId && state.pipeline_run_id && state.pipeline_run_id !== runId) {
        return { rowCount: 0, rows: [] };
      }
      state = {
        ...state,
        status: "ready",
        progress_percent: 100,
        progress_label: label,
        error_message: null,
      };
      return { rowCount: 1, rows: [{ id: state.id }] };
    }

    if (sql.includes("SET status = 'failed'")) {
      const [message, _id, runId] = values as [string, string, string | null];
      if (runId && state.pipeline_run_id && state.pipeline_run_id !== runId) {
        return { rowCount: 0, rows: [] };
      }
      state = {
        ...state,
        status: "failed",
        progress_percent: null,
        progress_label: null,
        error_message: message,
      };
      return { rowCount: 1, rows: [{ id: state.id }] };
    }

    if (sql.includes("SET status = $2")) {
      const [_id, status, pct, label, runId] = values as [
        string,
        string,
        number,
        string,
        string | null,
      ];
      if (runId && state.pipeline_run_id && state.pipeline_run_id !== runId) {
        return { rowCount: 0, rows: [] };
      }
      state = {
        ...state,
        status,
        progress_percent: pct,
        progress_label: label,
        error_message: null,
      };
      return { rowCount: 1, rows: [{ id: state.id }] };
    }

    return { rowCount: 1, rows: [{ id: state.id }] };
  };

  const publish = async (event: ProjectSseEvent) => {
    published.push(event);
  };

  return {
    deps: { query, publish },
    getState: () => state,
    setRunId: (nextRunId: string | null) => {
      state = { ...state, pipeline_run_id: nextRunId };
    },
    published,
  };
}

describe("pipeline run guards and retry progress reset", () => {
  it("ignores late progress, ready, and failed updates from an older run", async () => {
    const store = createFakeProjectStore("run-new");

    const progressApplied = await reportStageProgress(
      "proj-1",
      "ingesting",
      5,
      "Downloading source video...",
      { runId: "run-old" },
      store.deps,
    );
    assert.equal(progressApplied, false);
    assert.equal(store.getState().progress_percent, 96);
    assert.equal(store.getState().progress_label, "Finalizing media prep...");
    assert.equal(store.published.length, 0);

    const readyApplied = await markProjectReady(
      "proj-1",
      "All clips ready",
      { runId: "run-old" },
      store.deps,
    );
    assert.equal(readyApplied, false);
    assert.equal(store.getState().status, "ingesting");
    assert.equal(store.published.length, 0);

    const failedApplied = await markProjectFailed(
      "proj-1",
      "Stale failure",
      { runId: "run-old" },
      store.deps,
    );
    assert.equal(failedApplied, false);
    assert.equal(store.getState().status, "ingesting");
    assert.equal(store.published.length, 0);
  });

  it("persists progress and publishes reset=true on a real retry for the active run", async () => {
    const store = createFakeProjectStore("run-2");
    const reporter = createProgressReporter({
      projectId: "proj-1",
      status: "ingesting",
      runId: "run-2",
      initialPercent: 0,
      initialLabel: "Retrying...",
      deps: store.deps,
    });

    const applied = await reporter.emit(0, "Retrying...", { reset: true });
    assert.equal(applied, true);
    assert.equal(store.getState().progress_percent, 0);
    assert.equal(store.getState().progress_label, "Retrying...");
    assert.equal(store.published.length, 1);
    const evt = store.published[0];
    assert.equal(evt?.type, "project.status");
    if (evt?.type === "project.status") {
      assert.equal(evt.runId, "run-2");
      assert.equal(evt.reset, true);
      assert.equal(evt.percent, 0);
      assert.equal(evt.stageLabel, "Retrying...");
    }

    // Once a newer run takes over, the older reporter stops publishing.
    store.setRunId("run-3");
    const staleApplied = await reporter.emit(40, "Preparing preview video...");
    assert.equal(staleApplied, false);
    assert.equal(store.published.length, 1);
  });

  it("checks active pipeline run accurately", async () => {
    const store = createFakeProjectStore("run-active");
    assert.equal(
      await isActivePipelineRun("proj-1", "run-active", store.deps),
      true,
    );
    assert.equal(
      await isActivePipelineRun("proj-1", "run-older", store.deps),
      false,
    );
    assert.equal(
      await isActivePipelineRun("proj-1", undefined, store.deps),
      true,
    );
  });
});

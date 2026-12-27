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

  const getProjectRunId = async (_projectId: string) => ({
    exists: true,
    pipeline_run_id: state.pipeline_run_id,
  });

  const updateProjectIfActive = async (
    _projectId: string,
    runId: string | null,
    patch: Record<string, unknown>,
  ) => {
    if (runId !== null && state.pipeline_run_id && state.pipeline_run_id !== runId) {
      return false;
    }
    state = {
      ...state,
      ...(patch.status !== undefined ? { status: String(patch.status) } : {}),
      ...(patch.progress_percent !== undefined
        ? { progress_percent: patch.progress_percent as number | null }
        : {}),
      ...(patch.progress_label !== undefined
        ? { progress_label: patch.progress_label as string | null }
        : {}),
      ...(patch.error_message !== undefined
        ? { error_message: patch.error_message as string | null }
        : {}),
    };
    return true;
  };

  const publish = async (event: ProjectSseEvent) => {
    published.push(event);
  };

  return {
    deps: { getProjectRunId, updateProjectIfActive, publish },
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

    const progressOk = await reportStageProgress(
      "proj-1",
      "transcribing",
      40,
      "Late update",
      { runId: "run-old" },
      store.deps,
    );
    const readyOk = await markProjectReady(
      "proj-1",
      "Stale ready",
      { runId: "run-old" },
      store.deps,
    );
    const failedOk = await markProjectFailed(
      "proj-1",
      "Stale failure",
      { runId: "run-old" },
      store.deps,
    );

    assert.equal(progressOk, false);
    assert.equal(readyOk, false);
    assert.equal(failedOk, false);
    assert.equal(store.getState().status, "ingesting");
    assert.equal(store.getState().progress_percent, 96);
    assert.equal(store.published.length, 0);
  });

  it("persists progress and publishes reset=true on a real retry for the active run", async () => {
    const store = createFakeProjectStore("run-retry");
    const reporter = createProgressReporter({
      projectId: "proj-1",
      status: "ingesting",
      runId: "run-retry",
      initialPercent: 0,
      initialLabel: "Retrying...",
      deps: store.deps,
    });

    const ok = await reporter.emit(0, "Retrying...", { reset: true });
    assert.equal(ok, true);
    assert.equal(store.getState().progress_percent, 0);
    assert.equal(store.getState().progress_label, "Retrying...");
    assert.equal(store.published.length, 1);
    assert.equal(store.published[0]?.reset, true);
    reporter.stop();
  });

  it("checks active pipeline run accurately", async () => {
    const store = createFakeProjectStore("run-active");
    assert.equal(await isActivePipelineRun("proj-1", "run-active", store.deps), true);
    assert.equal(await isActivePipelineRun("proj-1", "run-stale", store.deps), false);
    store.setRunId("watchdog-failed-123");
    assert.equal(await isActivePipelineRun("proj-1", "run-active", store.deps), false);
  });
});

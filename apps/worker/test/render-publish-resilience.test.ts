import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { publishProjectEventBestEffort } from "../src/redis.js";

describe("render SSE publish resilience", () => {
  it("never throws when Redis publish times out so render jobs cannot be killed by pub/sub latency", async () => {
    const ok = await publishProjectEventBestEffort(
      {
        type: "clip.progress",
        projectId: "proj-1",
        clipId: "clip-1",
        status: "rendering",
        percent: 1,
        timestamp: new Date().toISOString(),
      },
      async () => {
        throw new Error("Redis publish timed out after 5s");
      },
    );
    assert.equal(ok, false);
  });

  it("returns true when Redis publish succeeds", async () => {
    const ok = await publishProjectEventBestEffort(
      {
        type: "clip.progress",
        projectId: "proj-1",
        clipId: "clip-1",
        status: "completed",
        percent: 100,
        timestamp: new Date().toISOString(),
      },
      async () => {},
    );
    assert.equal(ok, true);
  });
});

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import {
  createProjectEventsStream,
  type RedisSubscriberLike,
} from "../src/lib/sse-events.js";

class FakeRedisSubscriber extends EventEmitter implements RedisSubscriberLike {
  closed = false;
  failQuit = false;
  private onClose: () => void;

  constructor(onClose: () => void, opts?: { failQuit?: boolean }) {
    super();
    this.onClose = onClose;
    this.failQuit = Boolean(opts?.failQuit);
  }

  async subscribe(_channel: string): Promise<number> {
    return 1;
  }

  async unsubscribe(_channel: string): Promise<number> {
    return 0;
  }

  async quit(): Promise<string> {
    if (this.failQuit) {
      throw new Error("Connection already closed");
    }
    if (!this.closed) {
      this.closed = true;
      this.onClose();
    }
    return "OK";
  }

  disconnect(): void {
    if (!this.closed) {
      this.closed = true;
      this.onClose();
    }
  }
}

describe("Redis SSE live-progress connection lifecycle", () => {
  it("does not leak connections across repeated connect/disconnect cycles (abort and cancel)", async () => {
    let activeConnections = 0;
    let peakConnections = 0;
    let totalCreated = 0;

    for (let i = 0; i < 25; i++) {
      const ac = new AbortController();
      const stream = createProjectEventsStream({
        projectId: `proj-${i}`,
        channel: `project:proj-${i}:events`,
        signal: ac.signal,
        heartbeatMs: 60_000,
        createSubscriber: () => {
          activeConnections += 1;
          totalCreated += 1;
          peakConnections = Math.max(peakConnections, activeConnections);
          return new FakeRedisSubscriber(() => {
            activeConnections -= 1;
          });
        },
        loadInitialSnapshot: async () => ({
          status: "ingesting",
          error_message: null,
          progress_percent: 20,
          progress_label: "Downloading...",
        }),
      });

      const reader = stream.getReader();
      // Read initial connected event
      const first = await reader.read();
      assert.equal(first.done, false);

      if (i % 2 === 0) {
        ac.abort();
      } else {
        await reader.cancel();
      }

      // Allow quit() microtask to settle
      await new Promise((r) => setImmediate(r));
      assert.equal(
        activeConnections,
        0,
        `Connection leaked on iteration ${i}`,
      );
    }

    assert.equal(totalCreated, 25);
    assert.equal(peakConnections, 1);
    assert.equal(activeConnections, 0);
  });

  it("closes the subscriber on Redis error and falls back to disconnect() if quit() fails", async () => {
    let activeConnections = 0;
    let latestSub: FakeRedisSubscriber | null = null;
    const ac = new AbortController();

    const stream = createProjectEventsStream({
      projectId: "proj-err",
      channel: "project:proj-err:events",
      signal: ac.signal,
      heartbeatMs: 60_000,
      createSubscriber: () => {
        activeConnections += 1;
        latestSub = new FakeRedisSubscriber(
          () => {
            activeConnections -= 1;
          },
          { failQuit: true },
        );
        return latestSub;
      },
      loadInitialSnapshot: async () => null,
    });

    const reader = stream.getReader();
    await reader.read();
    assert.equal(activeConnections, 1);
    assert.ok(latestSub);

    // Emit a Redis socket error; must be handled and close the connection cleanly
    (latestSub as FakeRedisSubscriber).emit("error", new Error("ECONNRESET"));
    await new Promise((r) => setImmediate(r));

    assert.equal(activeConnections, 0);
  });

  it("does not open a Redis connection when the request signal is already aborted", async () => {
    let created = 0;
    const ac = new AbortController();
    ac.abort();

    const stream = createProjectEventsStream({
      projectId: "proj-aborted",
      channel: "project:proj-aborted:events",
      signal: ac.signal,
      createSubscriber: () => {
        created += 1;
        return new FakeRedisSubscriber(() => {});
      },
      loadInitialSnapshot: async () => null,
    });

    const reader = stream.getReader();
    const res = await reader.read();
    assert.equal(res.done, true);
    assert.equal(created, 0);
  });
});

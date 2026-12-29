import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { formatUserFriendlyError } from "@clipstack/shared";
import {
  isTransientFirestoreError,
  withFirestoreRetry,
} from "@clipstack/shared/firestore";
import {
  isTransientRedisError,
  mediaFastQueue,
  mediaRenderQueue,
  pubRedis,
  withRedisRetry,
} from "../src/redis.js";

describe("Transient Infrastructure Retries & User-Facing Error Formatting", () => {
  after(async () => {
    await Promise.allSettled([
      mediaFastQueue.close(),
      mediaRenderQueue.close(),
      pubRedis.disconnect(),
    ]);
  });
  it("retries transient Firestore 14 UNAVAILABLE / ETIMEDOUT errors with exponential backoff", async () => {
    const delays: number[] = [];
    let attempts = 0;

    const result = await withFirestoreRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          const err = new Error(
            "14 UNAVAILABLE: No connection established. Last error: Error: connect ETIMEDOUT 142.250.129.95:443. Resolution note: ",
          ) as Error & { code?: number };
          err.code = 14;
          throw err;
        }
        return "committed";
      },
      {
        label: "test:firestore",
        maxAttempts: 5,
        baseDelayMs: 100,
        maxDelayMs: 2000,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
    );

    assert.equal(result, "committed");
    assert.equal(attempts, 3);
    assert.equal(delays.length, 2);
    assert.ok(delays[0]! >= 100 && delays[0]! <= 125);
    assert.ok(delays[1]! >= 200 && delays[1]! <= 250);
  });

  it("does not retry permanent Firestore errors", async () => {
    let attempts = 0;
    await assert.rejects(
      () =>
        withFirestoreRetry(
          async () => {
            attempts += 1;
            const err = new Error("7 PERMISSION_DENIED: Missing permissions") as Error & {
              code?: number;
            };
            err.code = 7;
            throw err;
          },
          { maxAttempts: 5, baseDelayMs: 50, sleep: async () => undefined },
        ),
      /PERMISSION_DENIED/,
    );
    assert.equal(attempts, 1);
    assert.equal(isTransientFirestoreError(new Error("7 PERMISSION_DENIED")), false);
  });

  it("retries transient Redis errors with exponential backoff", async () => {
    const delays: number[] = [];
    let attempts = 0;

    const result = await withRedisRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          throw new Error("connect ETIMEDOUT");
        }
        return "queued";
      },
      {
        label: "test:redis",
        maxAttempts: 4,
        baseDelayMs: 100,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
    );

    assert.equal(result, "queued");
    assert.equal(attempts, 3);
    assert.equal(delays.length, 2);
    assert.ok(isTransientRedisError(new Error("Connection is closed")));
    assert.equal(isTransientRedisError(new Error("ERR syntax error")), false);
  });

  it("formats Firestore 14 UNAVAILABLE / ETIMEDOUT into plain user copy without Resolution note", () => {
    const raw =
      "14 UNAVAILABLE: No connection established. Last error: Error: connect ETIMEDOUT 142.250.129.95:443. Resolution note: ";
    const formatted = formatUserFriendlyError(raw, { context: "export" });
    assert.equal(formatted, "Connection problem, please retry");
    assert.ok(!formatted.includes("Resolution note"));
    assert.ok(!formatted.includes("142.250.129.95"));

    // Also strips empty trailing "Resolution note:" from any custom fallback string
    const stripped = formatUserFriendlyError("Export limit reached. Resolution note: ", {
      context: "export",
    });
    assert.equal(stripped, "Export limit reached");
  });
});

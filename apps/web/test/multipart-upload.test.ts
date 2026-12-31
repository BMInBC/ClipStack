import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  chooseUploadPartSizeBytes,
  makeUploadFileKey,
  PartUploadError,
  type ResumableUploadSession,
  runMultipartUpload,
  uploadPartXhr,
  validateResumeFileMatch,
} from "../src/lib/multipart-upload.js";

function make93MbSession(): {
  file: { name: string; size: number; lastModified: number; slice: (start: number, end: number) => Blob };
  session: ResumableUploadSession;
} {
  const size = 93 * 1024 * 1024;
  const partSize = 8 * 1024 * 1024;
  const totalParts = Math.ceil(size / partSize); // 12 parts
  const file = {
    name: "sample-93mb.mp4",
    size,
    lastModified: 1700000000000,
    slice: (start: number, end: number) => new Blob([new Uint8Array(Math.max(1, Math.min(16, end - start)))]),
  };
  const session: ResumableUploadSession = {
    fileKey: makeUploadFileKey(file),
    projectId: "00000000-0000-0000-0000-000000000123",
    uploadId: "upload-93mb",
    partSize,
    parts: Array.from({ length: totalParts }, (_, i) => ({
      partNumber: i + 1,
      url: `https://r2.example.com/bucket/key?partNumber=${i + 1}&v=1`,
    })),
    urlExpiresAtMs: Date.now() + 6 * 3600 * 1000,
    completedParts: {},
    failedPartNumbers: [],
    highestPercent: 0,
  };
  return { file, session };
}

describe("Resumable Multipart Upload", () => {
  it("caps concurrency at 2, drops to 1 after repeated network errors, and retries up to 5 times with increasing delays", async () => {
    const { file, session } = make93MbSession();
    let inFlight = 0;
    let maxObservedInFlight = 0;
    let inFlightAfterFailures = 0;
    let failuresSeen = 0;
    const attemptsByPart = new Map<number, number>();
    const retryDelays: number[] = [];

    const result = await runMultipartUpload({
      file,
      session,
      maxConcurrency: 2,
      degradedConcurrency: 1,
      degradeAfterFailures: 2,
      maxRetriesPerPart: 5,
      baseRetryDelayMs: 100,
      sleep: async (ms) => {
        retryDelays.push(ms);
      },
      refreshPartUrl: async (pn) => ({
        url: `https://r2.example.com/bucket/key?partNumber=${pn}&v=fresh`,
        expiresAt: new Date(Date.now() + 6 * 3600 * 1000).toISOString(),
      }),
      uploadPart: async (url) => {
        const match = url.match(/partNumber=(\d+)/);
        const pn = Number(match![1]);
        inFlight += 1;
        maxObservedInFlight = Math.max(maxObservedInFlight, inFlight);
        if (failuresSeen >= 2) {
          inFlightAfterFailures = Math.max(inFlightAfterFailures, inFlight);
        }
        try {
          await new Promise((r) => setTimeout(r, 4));
          const attempt = (attemptsByPart.get(pn) ?? 0) + 1;
          attemptsByPart.set(pn, attempt);
          // Part 2 fails 5 times with Firefox-style network error, succeeds on retry #5 (6th attempt)
          if (pn === 2 && attempt <= 5) {
            failuresSeen += 1;
            throw new PartUploadError("network", "Network error during chunk upload", {
              status: 0,
              retryable: true,
            });
          }
          return `"etag-${pn}"`;
        } finally {
          inFlight -= 1;
        }
      },
    });

    assert.equal(result.completedAll, true);
    assert.equal(result.uploadedParts, 12);
    assert.equal(maxObservedInFlight, 2);
    assert.equal(inFlightAfterFailures, 1);
    assert.equal(attemptsByPart.get(2), 6); // 1 initial + 5 retries
    assert.equal(retryDelays.length, 5);
    const expectedBases = [100, 200, 400, 800, 1600];
    expectedBases.forEach((base, i) => {
      assert.ok(
        retryDelays[i]! >= base && retryDelays[i]! <= base + 25,
        `Expected delay[${i}] in [${base}, ${base + 25}], got ${retryDelays[i]}`,
      );
    });
  });

  it("refreshes presigned URL when a part returns expired (403) or when the link is near expiry", async () => {
    const { file, session } = make93MbSession();
    const refreshedParts: number[] = [];
    const seenUrls: string[] = [];

    // Force part 1 to be near expiry on attempt 1, and part 2 to return 403 expired once
    session.urlExpiresAtMs = Date.now() + 30_000; // within 120s refresh margin
    let part2Attempts = 0;

    const result = await runMultipartUpload({
      file,
      session,
      sleep: async () => undefined,
      refreshPartUrl: async (pn) => {
        refreshedParts.push(pn);
        return {
          url: `https://r2.example.com/bucket/key?partNumber=${pn}&v=refreshed`,
          expiresAt: new Date(Date.now() + 6 * 3600 * 1000).toISOString(),
        };
      },
      uploadPart: async (url) => {
        seenUrls.push(url);
        const pn = Number(url.match(/partNumber=(\d+)/)![1]);
        if (pn === 2) {
          part2Attempts += 1;
          if (part2Attempts === 1) {
            throw new PartUploadError("expired", "Upload link expired (HTTP 403)", {
              status: 403,
              retryable: true,
            });
          }
        }
        return `"etag-${pn}"`;
      },
    });

    assert.equal(result.completedAll, true);
    assert.ok(refreshedParts.includes(1), "Should refresh near-expiry URL before sending");
    assert.ok(refreshedParts.includes(2), "Should refresh URL after 403 expired");
    assert.ok(seenUrls.some((u) => u.includes("partNumber=1&v=refreshed")));
    assert.ok(seenUrls.some((u) => u.includes("partNumber=2&v=refreshed")));
  });

  it("keeps all successful parts when one part exhausts retries and Retry uploads only the missing part", async () => {
    const { file, session } = make93MbSession();
    const run1Calls: number[] = [];

    // Run 1: Part 3 fails all 6 attempts; all other 11 parts succeed
    const run1 = await runMultipartUpload({
      file,
      session,
      maxRetriesPerPart: 5,
      baseRetryDelayMs: 1,
      sleep: async () => undefined,
      refreshPartUrl: async (pn) => ({
        url: `https://r2.example.com/bucket/key?partNumber=${pn}&v=2`,
      }),
      uploadPart: async (url) => {
        const pn = Number(url.match(/partNumber=(\d+)/)![1]);
        run1Calls.push(pn);
        if (pn === 3) {
          throw new PartUploadError("network", "Network error during chunk upload", {
            status: 0,
            retryable: true,
          });
        }
        return `"etag-${pn}"`;
      },
    });

    assert.equal(run1.completedAll, false);
    assert.equal(run1.uploadedParts, 11);
    assert.deepEqual(run1.failedPartNumbers, [3]);
    assert.equal(Object.keys(run1.session.completedParts).length, 11);
    assert.equal(run1.session.completedParts[3], undefined);
    // Every other part (1,2,4..12) finished even though part 3 failed
    for (let pn = 1; pn <= 12; pn++) {
      if (pn !== 3) assert.equal(run1.session.completedParts[pn], `"etag-${pn}"`);
    }

    // Run 2 (Retry button): ONLY part 3 is uploaded; zero re-uploads of parts 1,2,4..12
    const run2Calls: number[] = [];
    const run2 = await runMultipartUpload({
      file,
      session: run1.session,
      maxRetriesPerPart: 5,
      baseRetryDelayMs: 1,
      sleep: async () => undefined,
      refreshPartUrl: async (pn) => ({
        url: `https://r2.example.com/bucket/key?partNumber=${pn}&v=3`,
      }),
      uploadPart: async (url) => {
        const pn = Number(url.match(/partNumber=(\d+)/)![1]);
        run2Calls.push(pn);
        return `"etag-${pn}"`;
      },
    });

    assert.equal(run2.completedAll, true);
    assert.deepEqual(run2Calls, [3]);
    assert.equal(run2.uploadedParts, 12);
    assert.equal(run2.session.completedParts[3], `"etag-3"`);
  });

  it("never sets a fixed wall-clock xhr.timeout, lets slow active uploads finish, and aborts only on stall", async () => {
    const origXhr = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;

    class MockXhr {
      static instances: MockXhr[] = [];
      static mode: "slow_active" | "stalled" = "slow_active";
      timeout = -1;
      status = 200;
      responseText = "";
      aborted = false;
      upload = {
        onprogress: null as null | ((ev: { lengthComputable: boolean; loaded: number }) => void),
      };
      onload: null | (() => void) = null;
      onerror: null | (() => void) = null;
      ontimeout: null | (() => void) = null;
      constructor() {
        MockXhr.instances.push(this);
      }
      open() {}
      getResponseHeader(name: string) {
        return name.toLowerCase() === "etag" ? '"etag-slow"' : null;
      }
      abort() {
        this.aborted = true;
      }
      send() {
        if (MockXhr.mode === "slow_active") {
          // Total duration 140ms > stallTimeoutMs 80ms, but progress ticks every 35ms
          setTimeout(() => this.upload.onprogress?.({ lengthComputable: true, loaded: 100 }), 35);
          setTimeout(() => this.upload.onprogress?.({ lengthComputable: true, loaded: 200 }), 70);
          setTimeout(() => this.upload.onprogress?.({ lengthComputable: true, loaded: 300 }), 105);
          setTimeout(() => this.onload?.(), 135);
        }
        // In "stalled" mode, send nothing so the inactivity watchdog fires
      }
    }

    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = MockXhr;
    try {
      MockXhr.mode = "slow_active";
      const etag = await uploadPartXhr("https://r2.example.com/slow", new Blob(["abc"]), () => {}, {
        stallTimeoutMs: 80,
      });
      assert.equal(etag, '"etag-slow"');
      assert.equal(MockXhr.instances[0]!.timeout, 0);

      MockXhr.mode = "stalled";
      await assert.rejects(
        () =>
          uploadPartXhr("https://r2.example.com/stalled", new Blob(["abc"]), () => {}, {
            stallTimeoutMs: 60,
          }),
        (err: unknown) => err instanceof PartUploadError && err.kind === "timeout",
      );
      assert.equal(MockXhr.instances[1]!.aborted, true);
    } finally {
      (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = origXhr;
    }
  });

  it("handles a mid-upload network cut, stops with clear reason, and resumes after refresh uploading only missing chunks", async () => {
    const { file, session } = make93MbSession();
    // Simulate a network cut after parts 1..7 complete (parts 8..12 fail offline)
    let networkCut = false;
    const uploadedInRun1: number[] = [];
    const serverParts = new Map<number, string>();

    const firstRun = await runMultipartUpload({
      file,
      session,
      maxConcurrency: 2,
      maxRetriesPerPart: 3,
      baseRetryDelayMs: 10,
      sleep: async () => undefined,
      isOnline: () => !networkCut,
      waitForOnline: async () => false, // network stays offline during run 1
      refreshPartUrl: async (pn) => ({
        url: `https://r2.example.com/bucket/key?partNumber=${pn}&v=2`,
        expiresAt: new Date(Date.now() + 6 * 3600 * 1000).toISOString(),
      }),
      uploadPart: async (url) => {
        const pn = Number(url.match(/partNumber=(\d+)/)![1]);
        if (pn >= 8) {
          networkCut = true;
          throw new PartUploadError("network", "Network error during chunk upload", {
            status: 0,
            retryable: true,
          });
        }
        uploadedInRun1.push(pn);
        const etag = `"etag-r1-${pn}"`;
        serverParts.set(pn, etag);
        return etag;
      },
    });

    assert.equal(firstRun.completedAll, false);
    assert.equal(firstRun.uploadedParts, 7);
    assert.deepEqual(firstRun.failedPartNumbers, [8, 9, 10, 11, 12]);
    assert.match(firstRun.lastErrorMessage ?? "", /Internet connection lost/i);

    // Simulate a full page refresh: discard in-memory session and reconstruct
    // from server-side ListParts (`serverParts`) + fresh presigned URLs for missing chunks
    networkCut = false;
    const resumedSession: ResumableUploadSession = {
      fileKey: makeUploadFileKey(file),
      projectId: session.projectId,
      uploadId: session.uploadId,
      partSize: session.partSize,
      parts: session.parts.map((p) => ({
        partNumber: p.partNumber,
        url: serverParts.has(p.partNumber)
          ? ""
          : `https://r2.example.com/bucket/key?partNumber=${p.partNumber}&v=resumed`,
      })),
      urlExpiresAtMs: Date.now() + 6 * 3600 * 1000,
      completedParts: Object.fromEntries(serverParts.entries()),
      failedPartNumbers: [],
      highestPercent: 58,
    };

    const uploadedInRun2: number[] = [];
    const secondRun = await runMultipartUpload({
      file,
      session: resumedSession,
      maxConcurrency: 2,
      maxRetriesPerPart: 3,
      baseRetryDelayMs: 10,
      sleep: async () => undefined,
      isOnline: () => true,
      refreshPartUrl: async (pn) => ({
        url: `https://r2.example.com/bucket/key?partNumber=${pn}&v=fresh`,
        expiresAt: new Date(Date.now() + 6 * 3600 * 1000).toISOString(),
      }),
      uploadPart: async (url) => {
        const pn = Number(url.match(/partNumber=(\d+)/)![1]);
        uploadedInRun2.push(pn);
        return `"etag-r2-${pn}"`;
      },
    });

    assert.equal(secondRun.completedAll, true);
    assert.equal(secondRun.uploadedParts, 12);
    // Only the 5 missing parts were uploaded on resume — parts 1..7 were never re-sent!
    assert.deepEqual(
      uploadedInRun2.sort((a, b) => a - b),
      [8, 9, 10, 11, 12],
    );
    assert.equal(secondRun.session.completedParts[1], '"etag-r1-1"');
    assert.equal(secondRun.session.completedParts[12], '"etag-r2-12"');
  });

  it("verifies file identity (name, size, lastModified) before resuming an upload", () => {
    const original = {
      fileName: "Seth-Godin-Brand.mp4",
      fileSize: 333_715_768,
      fileLastModified: 1735488000000,
    };

    // Exact match passes
    assert.deepEqual(
      validateResumeFileMatch(
        {
          name: original.fileName,
          size: original.fileSize,
          lastModified: original.fileLastModified,
        },
        original,
      ),
      { ok: true },
    );

    // Different name fails
    const wrongName = validateResumeFileMatch(
      {
        name: "different-video.mp4",
        size: original.fileSize,
        lastModified: original.fileLastModified,
      },
      original,
    );
    assert.equal(wrongName.ok, false);
    if (!wrongName.ok) {
      assert.deepEqual(wrongName.mismatchFields, ["name"]);
      assert.match(wrongName.reason, /file name/i);
    }

    // Different size fails
    const wrongSize = validateResumeFileMatch(
      {
        name: original.fileName,
        size: original.fileSize + 1024,
        lastModified: original.fileLastModified,
      },
      original,
    );
    assert.equal(wrongSize.ok, false);
    if (!wrongSize.ok) {
      assert.deepEqual(wrongSize.mismatchFields, ["size"]);
      assert.match(wrongSize.reason, /file size/i);
    }

    // Different lastModified fails
    const wrongMtime = validateResumeFileMatch(
      {
        name: original.fileName,
        size: original.fileSize,
        lastModified: original.fileLastModified + 5000,
      },
      original,
    );
    assert.equal(wrongMtime.ok, false);
    if (!wrongMtime.ok) {
      assert.deepEqual(wrongMtime.mismatchFields, ["lastModified"]);
      assert.match(wrongMtime.reason, /last modified/i);
    }

    // Legacy upload without stored lastModified still validates name + size
    assert.deepEqual(
      validateResumeFileMatch(
        {
          name: original.fileName,
          size: original.fileSize,
          lastModified: 1735499999999,
        },
        {
          fileName: original.fileName,
          fileSize: original.fileSize,
          fileLastModified: null,
        },
      ),
      { ok: true },
    );
  });

  it("shows attempt numbers during retries, pauses after limited retries with clear reason, and flags pausedForOffline", async () => {
    const { file, session } = make93MbSession();
    const seenStatusTexts: string[] = [];

    const res = await runMultipartUpload({
      file,
      session,
      maxConcurrency: 2,
      maxRetriesPerPart: 3,
      baseRetryDelayMs: 10,
      sleep: async () => undefined,
      isOnline: () => true,
      refreshPartUrl: async (pn) => ({
        url: `https://r2.example.com/bucket/key?partNumber=${pn}&v=fresh`,
      }),
      onProgress: ({ statusText }) => {
        seenStatusTexts.push(statusText);
      },
      uploadPart: async (url) => {
        const pn = Number(url.match(/partNumber=(\d+)/)![1]);
        if (pn === 5) {
          throw new PartUploadError(
            "timeout",
            "Chunk upload stalled with no progress for 30s",
            { retryable: true },
          );
        }
        return `"etag-${pn}"`;
      },
    });

    assert.equal(res.completedAll, false);
    assert.equal(res.pausedForOffline, false);
    assert.deepEqual(res.failedPartNumbers, [5]);
    assert.match(res.lastErrorMessage ?? "", /Part 5:.*stalled/i);
    assert.ok(
      seenStatusTexts.some((t) => /Retrying part 5\/12 \(attempt 2\/4\)/i.test(t)),
      `Expected attempt 2/4 status text, saw: ${seenStatusTexts.join(" | ")}`,
    );
    assert.ok(
      seenStatusTexts.some((t) => /Retrying part 5\/12 \(attempt 4\/4\)/i.test(t)),
      `Expected attempt 4/4 status text, saw: ${seenStatusTexts.join(" | ")}`,
    );
  });

  it("uploads a full 10 GiB (10,737,418,240-byte) file in 160x64MiB parts with bounded concurrency, per-part URL refresh past 6h expiry, and mid-upload recovery", async () => {
    const TEN_GIB = 10 * 1024 * 1024 * 1024;
    const partSize = chooseUploadPartSizeBytes(TEN_GIB);
    assert.equal(partSize, 64 * 1024 * 1024);
    const totalParts = Math.ceil(TEN_GIB / partSize);
    assert.equal(totalParts, 160);

    let activeSlices = 0;
    let maxConcurrentSlices = 0;
    const virtual10GbFile = {
      size: TEN_GIB,
      slice(start = 0, end = TEN_GIB): Blob {
        const len = Math.max(0, Math.min(TEN_GIB, end) - Math.max(0, start));
        activeSlices += 1;
        if (activeSlices > maxConcurrentSlices) maxConcurrentSlices = activeSlices;
        return { size: len, type: "video/mp4" } as unknown as Blob;
      },
    };

    let fakeNowMs = Date.parse("2026-12-30T10:00:00.000Z");
    const initialExpiresAtMs = fakeNowMs + 6 * 3600 * 1000;

    const session: ResumableUploadSession = {
      fileKey: `4k-master.mp4:${TEN_GIB}:1700000000`,
      projectId: "11111111-1111-4111-8111-111111111111",
      uploadId: "r2-upload-10gb",
      partSize,
      parts: Array.from({ length: totalParts }, (_, i) => ({
        partNumber: i + 1,
        url: `https://r2.example/part/${i + 1}?exp=${initialExpiresAtMs}`,
      })),
      urlExpiresAtMs: initialExpiresAtMs,
      completedParts: {},
      failedPartNumbers: [],
      highestPercent: 0,
    };

    const refreshedParts = new Set<number>();
    let inFlightUploads = 0;
    let maxInFlightUploads = 0;
    let totalBytesUploaded = 0;
    let droppedPart80Once = false;

    const res = await runMultipartUpload({
      file: virtual10GbFile,
      session,
      maxConcurrency: 2,
      baseRetryDelayMs: 1,
      sleep: async () => {},
      now: () => fakeNowMs,
      isOnline: () => true,
      refreshPartUrl: async (partNumber) => {
        refreshedParts.add(partNumber);
        const nextExp = fakeNowMs + 6 * 3600 * 1000;
        return {
          url: `https://r2.example/part/${partNumber}?exp=${nextExp}`,
          expiresAt: new Date(nextExp).toISOString(),
        };
      },
      uploadPart: async (url, blob, onProgress) => {
        inFlightUploads += 1;
        if (inFlightUploads > maxInFlightUploads) maxInFlightUploads = inFlightUploads;
        try {
          const match = url.match(/\/part\/(\d+)\?exp=(\d+)/);
          assert.ok(match, `Unexpected URL: ${url}`);
          const partNum = Number(match[1]);
          const expMs = Number(match[2]);

          // Simulate a slow multi-hour upload crossing the 6-hour initial URL expiry at part 100
          if (partNum === 100) {
            fakeNowMs = initialExpiresAtMs + 60_000;
          }
          if (fakeNowMs >= expMs) {
            throw new PartUploadError("expired", "Upload link expired (HTTP 403)", {
              status: 403,
              retryable: true,
            });
          }
          if (partNum === 80 && !droppedPart80Once) {
            droppedPart80Once = true;
            throw new PartUploadError("network", "Simulated drop on part 80", {
              retryable: true,
            });
          }
          onProgress(blob.size);
          totalBytesUploaded += blob.size;
          return `"etag-part-${partNum}"`;
        } finally {
          inFlightUploads -= 1;
          activeSlices = Math.max(0, activeSlices - 1);
        }
      },
    });

    assert.equal(res.completedAll, true);
    assert.equal(res.uploadedParts, 160);
    assert.equal(res.failedPartNumbers.length, 0);
    assert.equal(totalBytesUploaded, TEN_GIB);
    assert.ok(maxInFlightUploads <= 2, `maxInFlightUploads=${maxInFlightUploads}`);
    assert.ok(maxConcurrentSlices <= 2, `maxConcurrentSlices=${maxConcurrentSlices}`);
    for (let p = 102; p <= 160; p++) {
      assert.ok(refreshedParts.has(p), `Part ${p} should refresh after 6h expiry`);
    }
  });

  it("pauses cleanly via AbortSignal, preserves completed parts, and resumes only remaining parts", async () => {
    const { file, session } = make93MbSession();
    const controller = new AbortController();
    const run1Parts: number[] = [];

    const run1 = await runMultipartUpload({
      file,
      session,
      maxConcurrency: 2,
      baseRetryDelayMs: 1,
      sleep: async () => undefined,
      signal: controller.signal,
      refreshPartUrl: async (pn) => ({
        url: `https://r2.example.com/bucket/key?partNumber=${pn}&v=2`,
      }),
      uploadPart: async (url, _blob, _onProgress, options) => {
        const pn = Number(url.match(/partNumber=(\d+)/)![1]);
        run1Parts.push(pn);
        if (pn <= 3) {
          return `"etag-${pn}"`;
        }
        // Pause as soon as part 4 begins
        controller.abort();
        if (options?.signal?.aborted) {
          throw new PartUploadError("aborted", "Upload paused", { retryable: false });
        }
        return `"etag-${pn}"`;
      },
    });

    assert.equal(run1.aborted, true);
    assert.equal(run1.completedAll, false);
    assert.ok(run1.uploadedParts >= 3 && run1.uploadedParts < 12);
    assert.equal(run1.session.completedParts[1], '"etag-1"');
    assert.equal(run1.session.completedParts[2], '"etag-2"');
    assert.equal(run1.session.completedParts[3], '"etag-3"');

    // Resume without AbortSignal: must NOT re-upload parts already in completedParts
    const alreadyDone = new Set(Object.keys(run1.session.completedParts).map(Number));
    const run2Parts: number[] = [];
    const run2 = await runMultipartUpload({
      file,
      session: run1.session,
      maxConcurrency: 2,
      baseRetryDelayMs: 1,
      sleep: async () => undefined,
      refreshPartUrl: async (pn) => ({
        url: `https://r2.example.com/bucket/key?partNumber=${pn}&v=3`,
      }),
      uploadPart: async (url) => {
        const pn = Number(url.match(/partNumber=(\d+)/)![1]);
        run2Parts.push(pn);
        return `"etag-${pn}"`;
      },
    });

    assert.equal(run2.aborted, false);
    assert.equal(run2.completedAll, true);
    assert.equal(run2.uploadedParts, 12);
    for (const pn of run2Parts) {
      assert.equal(alreadyDone.has(pn), false, `Part ${pn} should not be re-uploaded on resume`);
    }
    assert.equal(run2Parts.length + alreadyDone.size, 12);
  });
});

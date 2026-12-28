import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatUserFriendlyError,
  isInternalNetworkError,
} from "../src/errors.js";

describe("formatUserFriendlyError", () => {
  it("maps raw Node/DNS/socket errors during processing without leaking hostnames or blaming the user", () => {
    const cases = [
      "aborted",
      "write ECONNRESET",
      "getaddrinfo ENOTFOUND clipstack-media.64609eedeb2b00021d61a52e28c9c7ac.r2.cloudflarestorage.com",
      "connect ETIMEDOUT",
      "Stream isn't writeable and enableOfflineQueue options is false",
      "Redis publish timed out after 2s",
      "fetch failed",
      "socket hang up",
    ];

    for (const raw of cases) {
      assert.equal(isInternalNetworkError(raw), true, `expected network error: ${raw}`);
      const msg = formatUserFriendlyError(raw, { context: "processing" });
      assert.equal(
        msg,
        "A temporary connection issue interrupted processing. Your video is saved — click Try again to restart.",
      );
      assert.ok(!msg.includes("r2.cloudflarestorage.com"));
      assert.ok(!/your internet/i.test(msg));
    }
  });

  it("blames the user's connection only during upload failures", () => {
    const msg = formatUserFriendlyError("Failed to fetch", { context: "upload" });
    assert.equal(
      msg,
      "Your internet connection dropped while uploading. Check your connection and click Retry to continue.",
    );

    const corsNull = formatUserFriendlyError(
      "CORS request did not succeed. Status code: (null).",
      { context: "upload" },
    );
    assert.equal(
      corsNull,
      "Your internet connection dropped while uploading. Check your connection and click Retry to continue.",
    );
  });

  it("maps missing storage object, AI limits, rate limits, and JSON errors cleanly", () => {
    assert.equal(
      formatUserFriendlyError("The specified key does not exist."),
      "We couldn't find the uploaded video file. Please re-upload your video to try again.",
    );
    assert.match(
      formatUserFriendlyError("413 Request too large (TPM limit exceeded)"),
      /too large for the AI model/i,
    );
    assert.match(
      formatUserFriendlyError("429 rate_limit_exceeded"),
      /AI service is momentarily busy/i,
    );
    assert.match(
      formatUserFriendlyError('[{"code":"too_small","path":["candidates"]}]'),
      /couldn't match clips on the first pass/i,
    );
  });

  it("strips internal hostnames and stack traces for unknown errors", () => {
    const withHost =
      "Unexpected response from https://64609eedeb2b00021d61a52e28c9c7ac.r2.cloudflarestorage.com/clipstack-media";
    const msg = formatUserFriendlyError(withHost, { context: "processing" });
    assert.ok(!msg.includes("r2.cloudflarestorage.com"));
    assert.equal(
      msg,
      "Processing ran into a temporary issue. Your video is saved — click Try again to restart.",
    );

    const withStack =
      "Boom\n    at TCP.onStreamRead (node:internal/stream_base_commons:216:20)";
    assert.ok(!formatUserFriendlyError(withStack).includes("onStreamRead"));
  });

  it("preserves already user-friendly product messages", () => {
    const durationMsg =
      "Video duration (12000s) exceeds maximum allowed (10800s).";
    assert.equal(formatUserFriendlyError(durationMsg), durationMsg);

    const previewMsg =
      "The preview video didn't finish building correctly. Please try again.";
    assert.equal(formatUserFriendlyError(previewMsg), previewMsg);
  });
});

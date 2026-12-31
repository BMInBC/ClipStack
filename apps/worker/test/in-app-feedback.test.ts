import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  adminFounderMessageUpdateSchema,
  inAppFeedbackCreateSchema,
} from "@clipstack/shared";

describe("In-App Feedback & Founder Inbox Validation", () => {
  it("accepts clip download thumbs feedback with clipId and defaults publicConsent to false", () => {
    const parsed = inAppFeedbackCreateSchema.safeParse({
      feedbackKind: "clip_download",
      clipId: "clip-abc-123",
      projectId: "proj-1",
      thumb: "up",
      comment: "Great cut and captions!",
    });
    assert.equal(parsed.success, true);
    if (parsed.success) {
      assert.equal(parsed.data.clipId, "clip-abc-123");
      assert.equal(parsed.data.thumb, "up");
      assert.equal(parsed.data.publicConsent, false);
    }
  });

  it("accepts thumbs down with no comment (equal treatment for unhappy users)", () => {
    const parsed = inAppFeedbackCreateSchema.safeParse({
      feedbackKind: "clip_download",
      clipId: "clip-xyz-456",
      thumb: "down",
    });
    assert.equal(parsed.success, true);
    if (parsed.success) {
      assert.equal(parsed.data.thumb, "down");
      assert.equal(parsed.data.publicConsent, false);
    }
  });

  it("requires 1-5 star rating for 3-download milestone review and rejects empty submissions", () => {
    const empty = inAppFeedbackCreateSchema.safeParse({
      feedbackKind: "general_feedback",
      comment: "   ",
    });
    assert.equal(empty.success, false);

    const missingStars = inAppFeedbackCreateSchema.safeParse({
      feedbackKind: "milestone_review",
      comment: "Nice app",
    });
    assert.equal(missingStars.success, false);

    const outOfRange = inAppFeedbackCreateSchema.safeParse({
      feedbackKind: "milestone_review",
      starRating: 6,
    });
    assert.equal(outOfRange.success, false);

    const validMilestone = inAppFeedbackCreateSchema.safeParse({
      feedbackKind: "milestone_review",
      starRating: 5,
      comment: "Saves me hours every week",
      publicConsent: true,
    });
    assert.equal(validMilestone.success, true);
    if (validMilestone.success) {
      assert.equal(validMilestone.data.starRating, 5);
      assert.equal(validMilestone.data.publicConsent, true);
    }
  });

  it("supports admin publicApproved updates alongside status", () => {
    const ok = adminFounderMessageUpdateSchema.safeParse({
      publicApproved: true,
    });
    assert.equal(ok.success, true);

    const okStatus = adminFounderMessageUpdateSchema.safeParse({
      status: "read",
      publicApproved: false,
    });
    assert.equal(okStatus.success, true);
  });
});

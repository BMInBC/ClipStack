import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  adminProjectRemoveSchema,
  adminReportUpdateSchema,
} from "../src/schemas.js";

describe("Admin moderation schemas", () => {
  it("unticks markValidInfringement by default and requires a reason when ticked", () => {
    const defaultParsed = adminProjectRemoveSchema.safeParse({});
    assert.equal(defaultParsed.success, true);
    if (defaultParsed.success) {
      assert.equal(defaultParsed.data.markValidInfringement, false);
    }

    const noReason = adminProjectRemoveSchema.safeParse({
      markValidInfringement: true,
    });
    assert.equal(noReason.success, false);

    const shortReason = adminProjectRemoveSchema.safeParse({
      markValidInfringement: true,
      reason: "no",
    });
    assert.equal(shortReason.success, false);

    const validWithReason = adminProjectRemoveSchema.safeParse({
      markValidInfringement: true,
      reason: "Verified DMCA notice #42",
    });
    assert.equal(validWithReason.success, true);
  });

  it("requires adminNotes when issuing a strike via report update", () => {
    assert.equal(
      adminReportUpdateSchema.safeParse({ status: "dismissed" }).success,
      true,
    );
    assert.equal(
      adminReportUpdateSchema.safeParse({ status: "valid_removed" }).success,
      false,
    );
    assert.equal(
      adminReportUpdateSchema.safeParse({
        status: "valid_removed",
        adminNotes: "Confirmed unauthorized upload",
      }).success,
      true,
    );
  });
});

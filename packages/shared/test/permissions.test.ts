import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { teamMemberUpdateSchema } from "../src/schemas.js";

describe("teamMemberUpdateSchema permissions", () => {
  it("rejects assigning the owner role through member updates", () => {
    const res = teamMemberUpdateSchema.safeParse({ role: "owner" });
    assert.equal(res.success, false);
  });

  it("allows updating role to editor or viewer and updating monthly_credit_cap", () => {
    assert.equal(
      teamMemberUpdateSchema.safeParse({ role: "editor" }).success,
      true,
    );
    assert.equal(
      teamMemberUpdateSchema.safeParse({ role: "viewer" }).success,
      true,
    );
    assert.equal(
      teamMemberUpdateSchema.safeParse({ monthly_credit_cap: 100 }).success,
      true,
    );
  });
});

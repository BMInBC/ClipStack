import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateAssetEditPermission } from "../src/lib/asset-permissions.js";

describe("team asset edit permissions", () => {
  it("allows owners and team editors to edit team assets", () => {
    assert.deepEqual(evaluateAssetEditPermission({ role: "owner" }), {
      allowed: true,
      role: "owner",
    });
    assert.deepEqual(evaluateAssetEditPermission({ role: "editor" }), {
      allowed: true,
      role: "editor",
    });
  });

  it("blocks team viewers with 403 and outsiders with 404", () => {
    const viewer = evaluateAssetEditPermission({ role: "viewer" });
    assert.equal(viewer.allowed, false);
    if (!viewer.allowed) {
      assert.equal(viewer.status, 403);
    }

    const outsider = evaluateAssetEditPermission(null);
    assert.equal(outsider.allowed, false);
    if (!outsider.allowed) {
      assert.equal(outsider.status, 404);
    }
  });
});

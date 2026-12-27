import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  brandKitPatchSchema,
  mergeBrandKitUpdate,
} from "../src/schemas.js";

describe("brandKitPatchSchema and mergeBrandKitUpdate", () => {
  it("does not inject default voiceSamples when omitted from a partial patch", () => {
    const parsed = brandKitPatchSchema.parse({
      fontName: "Geist",
      fontSize: 72,
    });
    assert.equal("voiceSamples" in parsed, false);
    assert.equal(parsed.fontName, "Geist");
    assert.equal(parsed.fontSize, 72);
  });

  it("preserves existing voiceSamples and other unedited fields when merging a partial save", () => {
    const existing = {
      fontName: "Inter",
      fontSize: 64,
      primaryHex: "#C8F542",
      secondaryHex: "#FFFFFF",
      outlineHex: "#000000",
      marginV: 340,
      wordsPerLine: 4,
      voiceSamples: ["Direct, punchy founder tone.", "No fluff."],
      logoR2Key: "logos/team-1/logo.png",
      logoPosition: "top_right",
      futureCustomField: { enabled: true, version: 2 },
    };

    const patch = brandKitPatchSchema.parse({
      fontName: "Geist",
      primaryHex: "#F2503F",
    });

    const merged = mergeBrandKitUpdate(existing, patch);
    assert.equal(merged.fontName, "Geist");
    assert.equal(merged.primaryHex, "#F2503F");
    assert.deepEqual(merged.voiceSamples, [
      "Direct, punchy founder tone.",
      "No fluff.",
    ]);
    assert.equal(merged.logoR2Key, "logos/team-1/logo.png");
    assert.deepEqual(merged.futureCustomField, { enabled: true, version: 2 });
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildBrandKitSavePayload,
  canSaveBrandKitSettings,
} from "../src/lib/settings-form.js";

describe("settings form save guards and payload", () => {
  it("blocks saving before settings have loaded or after a failed load", () => {
    // Still loading initial settings
    assert.equal(
      canSaveBrandKitSettings({
        loading: true,
        loaded: false,
        locked: false,
        saving: false,
      }),
      false,
    );

    // Fetch finished with error -> loaded is still false (form holds defaults)
    assert.equal(
      canSaveBrandKitSettings({
        loading: false,
        loaded: false,
        locked: false,
        saving: false,
      }),
      false,
    );

    // Loaded, unlocked, idle -> allowed
    assert.equal(
      canSaveBrandKitSettings({
        loading: false,
        loaded: true,
        locked: false,
        saving: false,
      }),
      true,
    );

    // Locked or currently saving -> blocked
    assert.equal(
      canSaveBrandKitSettings({
        loading: false,
        loaded: true,
        locked: true,
        saving: false,
      }),
      false,
    );
    assert.equal(
      canSaveBrandKitSettings({
        loading: false,
        loaded: true,
        locked: false,
        saving: true,
      }),
      false,
    );
  });

  it("omits voiceSamples and unedited fields from the save payload", () => {
    const payload = buildBrandKitSavePayload({
      fontName: "Geist",
      fontSize: 70,
      primaryHex: "#F2503F",
      secondaryHex: "#FFFFFF",
      outlineHex: "#000000",
      marginV: 320,
      wordsPerLine: 4,
      voiceSamples: ["Existing sample that form does not edit"],
      logoR2Key: "logos/u1/logo.png",
      logoPosition: "top_left",
      logoScale: 0.16,
      logoOpacity: 0.95,
      customStyles: [],
    });

    assert.equal("voiceSamples" in payload, false);
    assert.equal(payload.fontName, "Geist");
    assert.equal(payload.logoR2Key, "logos/u1/logo.png");
    assert.equal(payload.logoPosition, "top_left");
  });
});

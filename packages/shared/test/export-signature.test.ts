import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeClipExportSignature } from "../src/index.js";

describe("computeClipExportSignature", () => {
  const base = {
    segments: [
      { start_sec: 10.123, end_sec: 25.456 },
      { start_sec: 40, end_sec: 52.5 },
    ],
    layout_mode: "crop_9_16" as const,
    aspect: "9:16" as const,
    resolution: "1080p" as const,
    crop: { x: 0.42, y: 0.5 },
    auto_track: true,
    moving_subject_track: false,
    style_id: "karaoke_lime",
    transitions: [{ cut_index: 0, mode: "hard_cut" as const }],
  };

  it("matches identically for equivalent float representations", () => {
    const sigA = computeClipExportSignature(base);
    const sigB = computeClipExportSignature({
      ...base,
      segments: [
        { start_sec: 10.1230001, end_sec: 25.4559999 },
        { start_sec: 40.0, end_sec: 52.5 },
      ],
      crop: { x: 0.420001, y: 0.5 },
    });
    assert.equal(sigA, sigB);
  });

  it("changes whenever any render-affecting edit changes", () => {
    const sigBase = computeClipExportSignature(base);
    assert.notEqual(
      sigBase,
      computeClipExportSignature({
        ...base,
        segments: [{ start_sec: 10.223, end_sec: 25.456 }, base.segments[1]!],
      }),
    );
    assert.notEqual(
      sigBase,
      computeClipExportSignature({ ...base, layout_mode: "split_screen" }),
    );
    assert.notEqual(
      sigBase,
      computeClipExportSignature({ ...base, aspect: "1:1" }),
    );
    assert.notEqual(
      sigBase,
      computeClipExportSignature({ ...base, resolution: "4k" }),
    );
    assert.notEqual(
      sigBase,
      computeClipExportSignature({ ...base, crop: { x: 0.6, y: 0.5 } }),
    );
    assert.notEqual(
      sigBase,
      computeClipExportSignature({ ...base, style_id: "viral_pop" }),
    );
    assert.notEqual(
      sigBase,
      computeClipExportSignature({
        ...base,
        transitions: [{ cut_index: 0, mode: "audio_crossfade", crossfade_ms: 80 }],
      }),
    );
  });
});


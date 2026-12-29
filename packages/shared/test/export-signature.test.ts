import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeClipExportSignature,
  isClipPatchRenderAffecting,
} from "../src/index.js";

describe("computeClipExportSignature", () => {
  const words = [
    { w: "Every", s: 10.2, e: 10.6 },
    { w: "single", s: 10.6, e: 11.0 },
    { w: "person", s: 41.0, e: 41.5 },
    { w: "outside", s: 70.0, e: 70.5 },
  ];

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
    words,
  };

  it("matches identically for equivalent float representations and unrelated word edits outside clip", () => {
    const sigA = computeClipExportSignature(base);
    const sigB = computeClipExportSignature({
      ...base,
      segments: [
        { start_sec: 10.1230001, end_sec: 25.4559999 },
        { start_sec: 40.0, end_sec: 52.5 },
      ],
      crop: { x: 0.420001, y: 0.5 },
      words: [
        words[0]!,
        words[1]!,
        words[2]!,
        { w: "edited-outside", s: 70.0, e: 70.5 },
      ],
    });
    assert.equal(sigA, sigB);
  });

  it("changes on every render-affecting edit: framing, aspect, tracking, crop, caption style, caption text, start/end, cuts, quality, transitions", () => {
    const sigBase = computeClipExportSignature(base);

    // 1. Framing
    assert.notEqual(
      sigBase,
      computeClipExportSignature({ ...base, layout_mode: "split_screen" }),
    );
    // 2. Aspect ratio
    assert.notEqual(
      sigBase,
      computeClipExportSignature({ ...base, aspect: "1:1" }),
    );
    // 3. Tracking (Speaker Track vs Manual Pan vs Moving Subject)
    assert.notEqual(
      sigBase,
      computeClipExportSignature({ ...base, auto_track: false }),
    );
    assert.notEqual(
      sigBase,
      computeClipExportSignature({
        ...base,
        auto_track: false,
        moving_subject_track: true,
      }),
    );
    // 4. Crop position
    assert.notEqual(
      sigBase,
      computeClipExportSignature({ ...base, crop: { x: 0.6, y: 0.5 } }),
    );
    // 5. Caption style
    assert.notEqual(
      sigBase,
      computeClipExportSignature({ ...base, style_id: "viral_pop" }),
    );
    // 6. Caption text inside clip
    assert.notEqual(
      sigBase,
      computeClipExportSignature({
        ...base,
        words: [
          { w: "EVERY", s: 10.2, e: 10.6 },
          words[1]!,
          words[2]!,
          words[3]!,
        ],
      }),
    );
    // 7. Start / end
    assert.notEqual(
      sigBase,
      computeClipExportSignature({
        ...base,
        segments: [{ start_sec: 10.223, end_sec: 25.456 }, base.segments[1]!],
      }),
    );
    // 8. Cuts (segment count / transitions)
    assert.notEqual(
      sigBase,
      computeClipExportSignature({
        ...base,
        segments: [{ start_sec: 10.123, end_sec: 25.456 }],
      }),
    );
    assert.notEqual(
      sigBase,
      computeClipExportSignature({
        ...base,
        transitions: [{ cut_index: 0, mode: "audio_crossfade", crossfade_ms: 80 }],
      }),
    );
    // 9. Export quality (resolution)
    assert.notEqual(
      sigBase,
      computeClipExportSignature({ ...base, resolution: "4k" }),
    );
  });

  it("classifies render-affecting patches vs title-only renames", () => {
    assert.equal(isClipPatchRenderAffecting({}), false);
    assert.equal(isClipPatchRenderAffecting({ style_id: "viral_pop" }), true);
    assert.equal(isClipPatchRenderAffecting({ caption_preset: "viral_pop" }), true);
    assert.equal(isClipPatchRenderAffecting({ layout_mode: "fit_blur" }), true);
    assert.equal(isClipPatchRenderAffecting({ aspect_ratio: "1:1" }), true);
    assert.equal(isClipPatchRenderAffecting({ resolution: "4k" }), true);
    assert.equal(isClipPatchRenderAffecting({ moving_subject_track: true }), true);
    assert.equal(isClipPatchRenderAffecting({ crop_config: { xOffsetRatio: 0.3 } }), true);
    assert.equal(isClipPatchRenderAffecting({ segments: [] }), true);
    assert.equal(isClipPatchRenderAffecting({ transitions: [] }), true);
  });
});

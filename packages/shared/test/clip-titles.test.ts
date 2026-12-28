import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  batchClipTitleInputs,
  didClipBoundariesChange,
  extractClipOwnText,
  isVagueTemplateTitle,
  parseClipTitleBatchResponse,
  sanitizeClipTitle,
  shouldRegenerateClipTitle,
  type WordToken,
} from "../src/index.js";

describe("clip titles helpers and validation", () => {
  it("extracts strictly the clip's own text from final boundaries", () => {
    const words: WordToken[] = [
      { w: "Earlier", s: 0, e: 0.4 },
      { w: "context", s: 0.5, e: 0.9 },
      { w: "Start", s: 10.0, e: 10.4 },
      { w: "badly", s: 10.5, e: 10.9 },
      { w: "today.", s: 11.0, e: 11.4 },
      { w: "Later", s: 20.0, e: 20.4 },
    ];
    const text = extractClipOwnText(words, [
      { start_sec: 9.9, end_sec: 11.5, start_word_idx: 2, end_word_idx: 4 },
    ]);
    assert.equal(text, "Start badly today.");
  });

  it("rejects vague template labels as the preselected style when a concrete option exists", () => {
    assert.equal(isVagueTemplateTitle("The Bad Start Blueprint"), true);
    assert.equal(isVagueTemplateTitle("Why starting badly beats waiting"), false);

    const parsed = parseClipTitleBatchResponse({
      titles: [
        {
          id: "S1",
          misheard_fixes: [
            { from: "sacramabulation", to: "circumambulation" },
          ],
          curiosity: "The Bad Start Blueprint",
          direct_benefit: "Why starting badly beats waiting for perfection",
          story: "How he stopped waiting to feel ready",
          best_style: "curiosity",
        },
      ],
    });

    const hit = parsed.get("S1");
    assert.ok(hit);
    // Automatically switched away from vague "Blueprint" to concrete option
    assert.equal(hit.options.selected_style, "direct_benefit");
    assert.equal(hit.title, "Why starting badly beats waiting for perfection");
    assert.deepEqual(hit.misheardFixes, [
      { from: "sacramabulation", to: "circumambulation" },
    ]);
  });

  it("sanitizes quotes/prefixes and trims cleanly without cutting mid-word", () => {
    const clean = sanitizeClipTitle(
      'Curiosity: "Why most creators quit right before results compound"',
      50,
    );
    assert.ok(clean.length <= 50);
    assert.equal(clean.startsWith("Why most creators"), true);
    assert.equal(clean.includes('"'), false);
  });

  it("batches clips into minimal calls respecting size and count limits", () => {
    const inputs = Array.from({ length: 10 }, (_, i) => ({
      id: `S${i + 1}`,
      text: "word ".repeat(120),
    }));
    const batches = batchClipTitleInputs(inputs, {
      maxBatchChars: 5500,
      maxPerBatch: 6,
    });
    assert.equal(batches.length, 2);
    assert.equal(batches[0]!.length, 6);
    assert.equal(batches[1]!.length, 4);
  });

  it("regenerates on boundary changes unless the user edited the title", () => {
    const changed = didClipBoundariesChange({
      prevStartSec: 10,
      prevEndSec: 50,
      prevSegments: [{ start_sec: 10, end_sec: 50 }],
      nextStartSec: 12,
      nextEndSec: 50,
      nextSegments: [{ start_sec: 12, end_sec: 50 }],
    });
    assert.equal(changed, true);
    assert.equal(
      shouldRegenerateClipTitle({
        boundariesChanged: true,
        titleEdited: false,
        explicitTitleProvided: false,
      }),
      true,
    );
    assert.equal(
      shouldRegenerateClipTitle({
        boundariesChanged: true,
        titleEdited: true,
        explicitTitleProvided: false,
      }),
      false,
    );
  });
});

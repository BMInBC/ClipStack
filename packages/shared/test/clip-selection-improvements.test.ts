import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deduplicateClipTitles } from "../src/clip-titles.js";
import {
  doSegmentSetsOverlap,
  suppressCrossClipMaterialDuplicates,
} from "../src/pipeline-v2.js";

describe("Cross-clip material deduplication", () => {
  it("detects overlapping segment sets accurately", () => {
    assert.equal(
      doSegmentSetsOverlap(
        [{ start_sec: 100, end_sec: 130 }],
        [{ start_sec: 120, end_sec: 160 }],
      ),
      true,
    );
    assert.equal(
      doSegmentSetsOverlap(
        [{ start_sec: 100, end_sec: 130 }],
        [{ start_sec: 200, end_sec: 240 }],
      ),
      false,
    );
  });

  it("drops remixes repeating single-clip material and drops overlapping remixes", () => {
    const singles = [
      {
        id: "C1",
        title: "Single story A",
        startSec: 100,
        endSec: 145,
        editorialScore: 90,
        payoff: 5,
      },
      {
        id: "C2",
        title: "Single story B",
        startSec: 300,
        endSec: 340,
        editorialScore: 84,
        payoff: 4,
      },
    ];
    const remixes = [
      {
        title: "Remix reusing story A",
        segments: [
          { start_sec: 100, end_sec: 145 },
          { start_sec: 500, end_sec: 530 },
        ],
        momentIds: ["M1", "M5"],
        editorialScore: 92, // within 4pt tie margin -> single wins!
        payoff: 5,
        totalSec: 75,
      },
      {
        title: "Fresh remix 1",
        segments: [
          { start_sec: 600, end_sec: 625 },
          { start_sec: 700, end_sec: 730 },
        ],
        momentIds: ["M6", "M7"],
        editorialScore: 88,
        payoff: 4,
        totalSec: 55,
      },
      {
        title: "Duplicate momentId remix 2",
        segments: [
          { start_sec: 700, end_sec: 730 },
          { start_sec: 800, end_sec: 825 },
        ],
        momentIds: ["M7", "M8"],
        editorialScore: 80,
        payoff: 4,
        totalSec: 55,
      },
    ];

    const res = suppressCrossClipMaterialDuplicates({ singles, remixes });
    assert.deepEqual(res.keptSingles.map((s) => s.id), ["C1", "C2"]);
    assert.deepEqual(res.keptRemixes.map((r) => r.title), ["Fresh remix 1"]);
    assert.equal(res.rejected.length, 2);
    assert.equal(res.rejected[0]?.stage, "remix_overlap");
    assert.match(res.rejected[0]?.reason ?? "", /Repeated material/i);
  });

  it("lets a clearly stronger single-idea remix win over a lower-scoring overlapping single", () => {
    const res = suppressCrossClipMaterialDuplicates({
      singles: [
        {
          id: "C1",
          title: "Partial single",
          startSec: 10,
          endSec: 30,
          editorialScore: 70,
          payoff: 3,
        },
      ],
      remixes: [
        {
          title: "Cohesive remix",
          segments: [
            { start_sec: 10, end_sec: 30 },
            { start_sec: 80, end_sec: 110 },
          ],
          momentIds: ["M1", "M2"],
          editorialScore: 95,
          payoff: 5,
          totalSec: 50,
        },
      ],
    });
    assert.equal(res.keptSingles.length, 0);
    assert.equal(res.keptRemixes.length, 1);
    assert.equal(res.rejected[0]?.stage, "overlap_with_kept");
  });
});

describe("Unique clip title deduplication", () => {
  it("switches to an unused title option on duplicate or near-duplicate collision", () => {
    const out = deduplicateClipTitles([
      {
        id: "S1",
        title: "What happens when AI only sees the cheapest option?",
        options: {
          curiosity: "What happens when AI only sees the cheapest option?",
          direct_benefit: "Why cheap AI creates a race to the bottom",
          story: "The Walmart lesson for AI buyers",
          selected_style: "curiosity",
        },
      },
      {
        id: "R1",
        title: "What happens when AI only sees the cheapest option?",
        options: {
          curiosity: "What happens when AI only sees the cheapest option?",
          direct_benefit: "How to avoid competing only on price with AI",
          story: "Why brands beat bots that buy cheap",
          selected_style: "curiosity",
        },
      },
      {
        id: "S2",
        title: "What happens when AI only sees the cheapest option?",
        options: null,
        ownText: "For example, Garage East made $30 million on email.",
      },
    ]);

    const t1 = out.get("S1")?.title;
    const t2 = out.get("R1")?.title;
    const t3 = out.get("S2")?.title;
    assert.equal(out.get("S1")?.changed, false);
    assert.equal(out.get("R1")?.changed, true);
    assert.equal(out.get("S2")?.changed, true);
    assert.equal(new Set([t1, t2, t3]).size, 3);
    assert.equal(t2, "How to avoid competing only on price with AI");
  });
});

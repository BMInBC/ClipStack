import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildSentenceUnits,
  chunkSentenceUnits,
  computeEditorialScoreFromRubric,
  dedupeOverlappingCandidates,
  parseTopicsFallback,
  resolveSentenceRangeToClipTimes,
  selectClipsWithTopicCoverage,
  sliceAndRebaseWordsForSegments,
  validateLabeledRemixSelection,
  validateRemixSelection,
  type JudgedCandidate,
  type WordToken,
} from "../src/index.js";

function makeWords(sentences: string[], startSec = 0, wordDur = 0.4, gap = 0.8): WordToken[] {
  const tokens: WordToken[] = [];
  let t = startSec;
  for (const s of sentences) {
    for (const w of s.split(/\s+/)) {
      tokens.push({
        w,
        s: Number(t.toFixed(3)),
        e: Number((t + wordDur).toFixed(3)),
        startMs: Math.round(t * 1000),
        endMs: Math.round((t + wordDur) * 1000),
        granularity: "word",
      });
      t += wordDur + 0.05;
    }
    t += gap;
  }
  return tokens;
}

describe("Clipping Pipeline v2 helpers", () => {
  it("assigns stable sentence IDs with exact word indices and timestamps", () => {
    const words = makeWords([
      "First sentence ends here.",
      "Second sentence finishes nicely.",
    ]);
    const units = buildSentenceUnits(words);
    assert.equal(units.length, 2);
    assert.equal(units[0]!.id, "S0001");
    assert.equal(units[1]!.id, "S0002");
    assert.equal(units[0]!.startWordIdx, 0);
    assert.equal(units[0]!.endWordIdx, 3);
    assert.equal(units[1]!.startWordIdx, 4);
    assert.equal(units[1]!.endWordIdx, 7);
    assert.ok(units[1]!.startSec > units[0]!.endSec);
  });

  it("chunks long transcripts on sentence boundaries with overlap", () => {
    const longSentences = Array.from(
      { length: 40 },
      (_, i) => `Sentence number ${i + 1} explains a practical lesson about building consistently over time.`,
    );
    const words = makeWords(longSentences, 0, 0.35, 0.6);
    const units = buildSentenceUnits(words);
    const chunks = chunkSentenceUnits(units, { maxChars: 1600, overlapSec: 20 });
    assert.ok(chunks.length >= 2);
    // Consecutive chunks overlap by at least one sentence ID
    const firstChunkIds = new Set(chunks[0]!.map((s) => s.id));
    const hasOverlap = chunks[1]!.some((s) => firstChunkIds.has(s.id));
    assert.equal(hasOverlap, true);
  });

  it("resolves valid sentence IDs to exact code-side times and rejects bad IDs/ranges", () => {
    const words = makeWords(
      Array.from({ length: 12 }, (_, i) => `Point ${i + 1} gives a clear example today.`),
      0,
      0.4,
      0.2,
    );
    const units = buildSentenceUnits(words);
    const map = new Map(units.map((u) => [u.id, u]));

    const ok = resolveSentenceRangeToClipTimes(map, words, "S0001", "S0005", {
      minSec: 10,
      maxSec: 60,
    });
    assert.ok(ok);
    assert.equal(ok.startWordIdx, units[0]!.startWordIdx);
    assert.equal(ok.endWordIdx, units[4]!.endWordIdx);

    // Unknown ID rejected
    assert.equal(resolveSentenceRangeToClipTimes(map, words, "S9999", "S0005"), null);
    // Reversed range rejected
    assert.equal(resolveSentenceRangeToClipTimes(map, words, "S0005", "S0002"), null);
    // Outside allowedIds rejected (Judge fix guard)
    assert.equal(
      resolveSentenceRangeToClipTimes(map, words, "S0001", "S0005", {
        minSec: 10,
        maxSec: 60,
        allowedIds: new Set(["S0002", "S0003"]),
      }),
      null,
    );
  });

  it("merges overlapping candidates and unions topic IDs", () => {
    const deduped = dedupeOverlappingCandidates([
      { startSec: 10, endSec: 50, topicIds: ["T1"], title: "A", why: "a" },
      { startSec: 12, endSec: 55, topicIds: ["T2"], title: "B", why: "b" },
      { startSec: 120, endSec: 160, topicIds: ["T3"], title: "C", why: "c" },
    ]);
    assert.equal(deduped.length, 2);
    assert.deepEqual(deduped[0]!.topicIds.sort(), ["T1", "T2"]);
    assert.equal(deduped[0]!.title, "B");
  });

  it("enforces topic coverage first and reports missing/unprocessed topics accurately", () => {
    const base: Omit<JudgedCandidate, "id" | "startSec" | "endSec" | "topicIds" | "editorialScore" | "verdict"> = {
      startId: "S0001",
      endId: "S0005",
      startWordIdx: 0,
      endWordIdx: 10,
      title: "Clip",
      why: "why",
      openingQuote: "hi",
      text: "hi",
      sourceChunkIdx: 0,
      hook: 4,
      standalone: 4,
      payoff: 4,
      relevance: 4,
      bestPlatform: "tiktok",
      judgeReason: "solid",
    };

    const judged: JudgedCandidate[] = [
      { ...base, id: "C1", startSec: 10, endSec: 40, topicIds: [], editorialScore: 95, verdict: "keep" },
      { ...base, id: "C2", startSec: 100, endSec: 130, topicIds: ["T1"], editorialScore: 70, verdict: "keep" },
      { ...base, id: "C3", startSec: 200, endSec: 230, topicIds: ["T2"], editorialScore: 75, verdict: "fix" },
      { ...base, id: "C4", startSec: 300, endSec: 330, topicIds: ["T3"], editorialScore: 90, verdict: "reject" },
    ];

    const { selected, coverage } = selectClipsWithTopicCoverage({
      judged,
      topics: [
        { id: "T1", label: "Dangote", variants: [] },
        { id: "T2", label: "Bartlett", variants: [] },
        { id: "T3", label: "Missing", variants: [] },
      ],
      maxTotal: 2,
      hasFailedChunks: false,
    });

    assert.deepEqual(
      selected.map((c) => c.id),
      ["C2", "C3"],
    );
    assert.deepEqual(
      coverage.map((c) => c.status),
      ["found", "found", "not_found"],
    );

    const partial = selectClipsWithTopicCoverage({
      judged,
      topics: [{ id: "T3", label: "Unprocessed topic", variants: [] }],
      maxTotal: 2,
      hasFailedChunks: true,
    });
    assert.equal(partial.coverage[0]!.status, "unprocessed");
    assert.equal(
      computeEditorialScoreFromRubric({ hook: 5, standalone: 5, payoff: 5, relevance: 5 }),
      100,
    );
  });

  it("validates remix selections for count, non-overlap, and total duration", () => {
    const map = new Map([
      ["C1", { startSec: 10, endSec: 35, startWordIdx: 0, endWordIdx: 20 }],
      ["C2", { startSec: 30, endSec: 55, startWordIdx: 15, endWordIdx: 35 }], // overlaps C1
      ["C3", { startSec: 100, endSec: 130, startWordIdx: 50, endWordIdx: 80 }],
      ["C4", { startSec: 200, endSec: 210, startWordIdx: 90, endWordIdx: 95 }],
    ]);

    assert.ok(validateRemixSelection(["C1", "C3"], map, { minTotalSec: 35, maxTotalSec: 95 }));
    assert.equal(validateRemixSelection(["C1", "C2"], map), null); // overlap
    assert.equal(validateRemixSelection(["C1", "C1"], map), null); // duplicate
    assert.equal(validateRemixSelection(["C1", "C4"], map, { minTotalSec: 40, maxTotalSec: 95 }), null); // too short
    assert.equal(validateRemixSelection(["C1"], map), null); // <2 moments
  });

  it("validates labeled remix cuts (hook -> support -> payoff), preserves out-of-order play order, and drops invalid cuts", () => {
    const map = new Map([
      // Early segment (support)
      ["M1", { startSec: 10, endSec: 30, startWordIdx: 0, endWordIdx: 20 }], // 20s
      // Middle segment (payoff)
      ["M2", { startSec: 60, endSec: 85, startWordIdx: 30, endWordIdx: 55 }], // 25s
      // Late segment (hook - out of chronological order!)
      ["M3", { startSec: 120, endSec: 140, startWordIdx: 80, endWordIdx: 100 }], // 20s
      // Overlaps M1
      ["M4", { startSec: 25, endSec: 45, startWordIdx: 15, endWordIdx: 35 }], // 20s
      // Too short when paired with M1 (20 + 10 = 30 < 35)
      ["M5", { startSec: 200, endSec: 210, startWordIdx: 110, endWordIdx: 120 }], // 10s
      // Very long moment to exceed 95s
      ["M6", { startSec: 300, endSec: 380, startWordIdx: 130, endWordIdx: 210 }], // 80s
    ]);

    // Valid out-of-chronological-order remix: [M3 hook, M1 support, M2 payoff] = 65s
    const valid = validateLabeledRemixSelection(
      [
        { momentId: "M3", role: "hook" },
        { momentId: "M1", role: "support" },
        { momentId: "M2", role: "payoff" },
      ],
      map,
    );
    assert.ok(valid);
    assert.deepEqual(
      valid.map((s) => s.start_sec),
      [120, 10, 60],
    );

    // Valid 2-cut remix: hook + payoff = 45s
    const validTwo = validateLabeledRemixSelection(
      [
        { momentId: "M3", role: "hook" },
        { momentId: "M2", role: "payoff" },
      ],
      map,
    );
    assert.ok(validTwo);
    assert.deepEqual(
      validTwo.map((s) => s.start_sec),
      [120, 60],
    );

    // Wrong first role
    assert.equal(
      validateLabeledRemixSelection(
        [
          { momentId: "M1", role: "support" },
          { momentId: "M2", role: "payoff" },
        ],
        map,
      ),
      null,
    );
    // Wrong last role
    assert.equal(
      validateLabeledRemixSelection(
        [
          { momentId: "M1", role: "hook" },
          { momentId: "M2", role: "support" },
        ],
        map,
      ),
      null,
    );
    // Non-support role in middle
    assert.equal(
      validateLabeledRemixSelection(
        [
          { momentId: "M3", role: "hook" },
          { momentId: "M1", role: "hook" },
          { momentId: "M2", role: "payoff" },
        ],
        map,
      ),
      null,
    );
    assert.equal(
      validateLabeledRemixSelection(
        [
          { momentId: "M3", role: "hook" },
          { momentId: "M1", role: "payoff" },
          { momentId: "M2", role: "payoff" },
        ],
        map,
      ),
      null,
    );
    // Duplicate ID
    assert.equal(
      validateLabeledRemixSelection(
        [
          { momentId: "M2", role: "hook" },
          { momentId: "M2", role: "payoff" },
        ],
        map,
      ),
      null,
    );
    // Unknown ID
    assert.equal(
      validateLabeledRemixSelection(
        [
          { momentId: "M99", role: "hook" },
          { momentId: "M2", role: "payoff" },
        ],
        map,
      ),
      null,
    );
    // Overlapping source times
    assert.equal(
      validateLabeledRemixSelection(
        [
          { momentId: "M1", role: "hook" },
          { momentId: "M4", role: "payoff" },
        ],
        map,
      ),
      null,
    );
    // Total duration < 35s
    assert.equal(
      validateLabeledRemixSelection(
        [
          { momentId: "M1", role: "hook" },
          { momentId: "M5", role: "payoff" },
        ],
        map,
      ),
      null,
    );
    // Total duration > 95s
    assert.equal(
      validateLabeledRemixSelection(
        [
          { momentId: "M1", role: "hook" },
          { momentId: "M6", role: "payoff" },
        ],
        map,
      ),
      null,
    );
    // Fewer than 2 cuts
    assert.equal(
      validateLabeledRemixSelection([{ momentId: "M1", role: "hook" }], map),
      null,
    );
    // More than 4 cuts
    assert.equal(
      validateLabeledRemixSelection(
        [
          { momentId: "M1", role: "hook" },
          { momentId: "M2", role: "support" },
          { momentId: "M3", role: "support" },
          { momentId: "M5", role: "support" },
          { momentId: "M6", role: "payoff" },
        ],
        map,
      ),
      null,
    );
  });

  it("rebases caption words in exact play order for out-of-chronological-order segments", () => {
    const words = makeWords(["Early context line.", "Late opening hook."], 0, 0.5, 10);
    // Sentence 1 is early (0..~1.65s), Sentence 2 is late (~12.65..~14.3s)
    const earlyEnd = words[2]!.e;
    const lateStart = words[3]!.s;
    const lateEnd = words[5]!.e;

    const rebased = sliceAndRebaseWordsForSegments(words, [
      { start_sec: lateStart, end_sec: lateEnd },
      { start_sec: 0, end_sec: earlyEnd },
    ]);

    assert.deepEqual(
      rebased.map((w) => w.w),
      ["Late", "opening", "hook.", "Early", "context", "line."],
    );
    assert.equal(rebased[0]!.s, 0);
    assert.ok(rebased[3]!.s >= rebased[2]!.e);
    assert.ok(rebased[3]!.s > 0);
  });

  it("falls back to extracting numbered/bulleted lines from custom prompt", () => {
    const topics = parseTopicsFallback(`Create clips:\n1. Dangote lesson\n2. Overprotecting a child\n- Perfectionism`);
    assert.equal(topics.length, 3);
    assert.equal(topics[0]!.id, "T1");
    assert.equal(topics[0]!.label, "Dangote lesson");
    assert.equal(topics[2]!.id, "T3");
  });
});

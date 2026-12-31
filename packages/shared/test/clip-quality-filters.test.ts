import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildSentenceUnits,
  detectInternalContradictionOrMisspeak,
  detectSponsorReadSentenceIds,
  detectTeaserColdOpenSentenceIndices,
  didRepairImproveOrHoldClip,
  repairClipOpeningAndEnding,
  suppressSamePointDuplicates,
  type WordToken,
} from "../src/index.js";

function toWords(sentences: string[], startSec = 0, wordDur = 0.4, gap = 0.5): WordToken[] {
  const out: WordToken[] = [];
  let cursor = startSec;
  for (const s of sentences) {
    for (const w of s.split(/\s+/).filter(Boolean)) {
      out.push({ w, s: Number(cursor.toFixed(3)), e: Number((cursor + wordDur).toFixed(3)) });
      cursor += wordDur + 0.05;
    }
    cursor += gap;
  }
  return out;
}

describe("Clip quality filters (general, zero hard-coding)", () => {
  it("detects cold-open teaser sentences that reappear later in the video", () => {
    const filler = Array.from(
      { length: 40 },
      (_, i) => `Body discussion point number ${i + 1} explores practical customer retention tactics carefully.`,
    );
    const words = toWords([
      "Great products always stand on their own legs before you spend on advertising.",
      "Welcome back to the weekly founder interview podcast with our guest.",
      "It is always better to dominate twenty small stores than struggle inside one hundred.",
      ...filler,
      "Great products always stand on their own legs before you spend on advertising.",
      "More filler commentary follows about product positioning and customer demand.",
      "It is always better to dominate twenty small stores than struggle inside one hundred.",
    ]);
    const sents = buildSentenceUnits(words);
    const detected = detectTeaserColdOpenSentenceIndices(sents);
    assert.ok(detected.teaserSentenceIds.has("S0001"));
    assert.ok(detected.teaserSentenceIds.has("S0002")); // bridged intro card inside teaser
    assert.ok(detected.teaserSentenceIds.has("S0003"));
    assert.equal(detected.teaserSentenceIds.has("S0044"), false); // later full version kept!
  });

  it("detects embedded sponsor reads without flagging casual website mentions", () => {
    const words = toWords([
      "We built our early website to share nutritional facts with curious shoppers.",
      "Now let's take a quick break from the conversation to talk about our sponsor.",
      "They are officially partnered with our show and listeners get 30% off with the code SAVE30.",
      "Just head to example dot com forward slash podcast to claim your trial today.",
      "All right, now let's jump back into the show.",
      "After launching in twenty stores, repeat purchases accelerated every single month.",
    ]);
    const sents = buildSentenceUnits(words);
    const sponsorIds = detectSponsorReadSentenceIds(sents);
    assert.equal(sponsorIds.has("S0001"), false);
    assert.ok(sponsorIds.has("S0002"));
    assert.ok(sponsorIds.has("S0003"));
    assert.ok(sponsorIds.has("S0004"));
    assert.ok(sponsorIds.has("S0005"));
    assert.equal(sponsorIds.has("S0006"), false);
  });

  it("trims conversational lead-ins and trailing interviewer prompts without mid-sentence cuts", () => {
    const words = toWords([
      "Yeah, I mean, most teams spend way too much energy chasing vanity metrics instead of real buyers.",
      "When you focus strictly on repeat customers, word of mouth compounds much faster.",
      "Can you give me an example?",
    ]);
    const sents = buildSentenceUnits(words);
    const repaired = repairClipOpeningAndEnding(words, sents, 0, words.length - 1, {
      minDurationSec: 4,
      maxDurationSec: 60,
    });
    assert.equal(repaired.droppedLeadingConnector, true);
    assert.equal(repaired.trimmedTrailingPrompt, true);
    assert.ok(repaired.text.startsWith("most teams spend"));
    assert.ok(repaired.text.endsWith("much faster."));
    assert.equal(repaired.text.includes("Can you give me an example?"), false);
  });

  it("flags internal contradiction/misspeak without deleting spoken words", () => {
    const text =
      "My advice is that rapid scale is definitely your friend because the thing that eats cash is rapid scale.";
    const flags = detectInternalContradictionOrMisspeak(text);
    assert.equal(flags.length, 1);
    assert.equal(flags[0]!.kind, "possible_misspeak");
    assert.ok(flags[0]!.suggested_cut.length > 0);
  });

  it("reverts repairs that make a clip worse or jump between unrelated ideas", () => {
    assert.equal(
      didRepairImproveOrHoldClip(
        { verdict: "keep", editorialScore: 85, standalone: 4, payoff: 4, singleIdea: true },
        { verdict: "keep", editorialScore: 70, standalone: 3, payoff: 4, singleIdea: true },
      ),
      false,
    );
    assert.equal(
      didRepairImproveOrHoldClip(
        { verdict: "fix", editorialScore: 60, standalone: 3, payoff: 3, singleIdea: true },
        { verdict: "keep", editorialScore: 80, standalone: 4, payoff: 4, singleIdea: false },
      ),
      false,
    );
    assert.equal(
      didRepairImproveOrHoldClip(
        { verdict: "fix", editorialScore: 60, standalone: 3, payoff: 3, singleIdea: true },
        { verdict: "keep", editorialScore: 85, standalone: 5, payoff: 4, singleIdea: true },
      ),
      true,
    );
  });

  it("suppresses conceptual same-point duplicates even without timestamp overlap", () => {
    const res = suppressSamePointDuplicates([
      {
        id: "C1",
        title: "Celebrity endorsements are overvalued",
        thesis: "Paid celebrity endorsements rarely drive lasting brand growth.",
        text: "A",
        startSec: 2091,
        endSec: 2128,
        editorialScore: 80,
      },
      {
        id: "C2",
        title: "Celebrities rarely move the needle",
        thesis: "Celebrity endorsements rarely drive meaningful brand growth.",
        text: "B",
        startSec: 2359,
        endSec: 2379,
        editorialScore: 55,
      },
      {
        id: "C3",
        title: "Retail depth beats wide distribution",
        thesis: "Selling strongly in fewer stores beats weak velocity in many stores.",
        text: "C",
        startSec: 1400,
        endSec: 1460,
        editorialScore: 85,
      },
    ]);
    assert.equal(res.kept.length, 2);
    assert.equal(res.rejected.length, 1);
    assert.equal(res.rejected[0]!.id, "C2");
    assert.equal(res.rejected[0]!.stage, "same_point_duplicate");
  });
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  areTitlesSemanticallySimilar,
  buildClipTitleBatchUserPrompt,
  buildConsolidatedTitleText,
  buildProjectEditTimeline,
  bumpClipFieldVersions,
  checkClipFieldVersionConflict,
  CLIP_HOOK_STYLES,
  CLIP_TITLE_MAX_CHARS,
  type ClipTitleOptions,
  clipUpdateSchema,
  deduplicateClipTitles,
  didClipBoundariesChange,
  evaluateClipTitleCandidate,
  getClipPatchDomains,
  getClipTitleCandidates,
  getTitleForStyle,
  isClipTitleProtectedFromAutoOverwrite,
  isVagueTemplateTitle,
  normalizeClipEditData,
  parseClipTitleBatchResponse,
  preserveManualTitlesOnReprocess,
  SAFE_DIRECT_CLIP_TITLE_CHARS,
  selectBestTitleCandidate,
  shouldRegenerateClipTitle,
  splitTranscriptForTitleAnalysis,
  validateManualClipTitle,
} from "@clipstack/shared";
import { generateBatchedClipTitles } from "../src/processors/pipeline-v2.js";

// ============================================================================
// PART A: AI TITLE GENERATION — 10 SCENARIOS & LONG TRANSCRIPT HANDLING
// ============================================================================

test("AI title generation: handles all 10 clip scenarios with dynamic hook styles and analysis", () => {
  const scenarios = [
    {
      id: "S1_story",
      best_style: "story",
      content_type: "personal_experience",
      options: [
        {
          style: "story",
          title: "How Losing My Biggest Client Saved the Company",
          scores: { accuracy: 96, hook_strength: 90, clarity: 92, specificity: 88, curiosity: 84, promise_fulfilment: 94 },
        },
        {
          style: "transformation",
          title: "From One Client to Forty After a Bad Month",
          scores: { accuracy: 92, hook_strength: 82, clarity: 86, specificity: 84, curiosity: 76, promise_fulfilment: 90 },
        },
        {
          style: "warning_mistake",
          title: "Why Relying on One Client Nearly Broke Us",
          scores: { accuracy: 94, hook_strength: 84, clarity: 88, specificity: 82, curiosity: 74, promise_fulfilment: 92 },
        },
      ],
    },
    {
      id: "S2_educational",
      best_style: "direct_benefit",
      content_type: "tutorial",
      options: [
        {
          style: "direct_benefit",
          title: "How to Cut Cold Email Replies in Half With Two Lines",
          scores: { accuracy: 94, hook_strength: 88, clarity: 92, specificity: 90, curiosity: 76, promise_fulfilment: 94 },
        },
        {
          style: "specific_insight",
          title: "Why Short First Sentences Beat Long Introductions",
          scores: { accuracy: 92, hook_strength: 82, clarity: 90, specificity: 84, curiosity: 74, promise_fulfilment: 90 },
        },
        {
          style: "problem_pain",
          title: "Why Nobody Replies to Your Outreach Emails",
          scores: { accuracy: 90, hook_strength: 80, clarity: 88, specificity: 78, curiosity: 78, promise_fulfilment: 88 },
        },
      ],
    },
    {
      id: "S3_contrarian",
      best_style: "contrarian",
      content_type: "opinion",
      options: [
        {
          style: "contrarian",
          title: "Stop Asking Customers What Features They Want",
          scores: { accuracy: 95, hook_strength: 92, clarity: 94, specificity: 88, curiosity: 82, promise_fulfilment: 92 },
        },
        {
          style: "strong_opinion",
          title: "Customer Feature Requests Ruin Good Products",
          scores: { accuracy: 90, hook_strength: 86, clarity: 88, specificity: 82, curiosity: 76, promise_fulfilment: 88 },
        },
        {
          style: "question",
          title: "Should You Build What Users Ask For?",
          scores: { accuracy: 92, hook_strength: 76, clarity: 90, specificity: 78, curiosity: 80, promise_fulfilment: 88 },
        },
      ],
    },
    {
      id: "S4_common_mistake",
      best_style: "warning_mistake",
      content_type: "educational",
      options: [
        {
          style: "warning_mistake",
          title: "The Hiring Mistake That Costs Startups Six Months",
          scores: { accuracy: 94, hook_strength: 90, clarity: 90, specificity: 88, curiosity: 82, promise_fulfilment: 92 },
        },
        {
          style: "problem_pain",
          title: "Why Senior Hires Struggle in Early Teams",
          scores: { accuracy: 92, hook_strength: 82, clarity: 88, specificity: 84, curiosity: 76, promise_fulfilment: 90 },
        },
        {
          style: "direct_benefit",
          title: "What to Check Before Hiring Your First Manager",
          scores: { accuracy: 90, hook_strength: 80, clarity: 88, specificity: 82, curiosity: 72, promise_fulfilment: 88 },
        },
      ],
    },
    {
      id: "S5_statistic",
      best_style: "specific_insight",
      content_type: "interview_insight",
      options: [
        {
          style: "specific_insight",
          title: "Why 70% of SaaS Trials End After Day Two",
          scores: { accuracy: 96, hook_strength: 90, clarity: 92, specificity: 94, curiosity: 84, promise_fulfilment: 94 },
        },
        {
          style: "problem_pain",
          title: "Where Most Trial Users Drop Off in Onboarding",
          scores: { accuracy: 92, hook_strength: 80, clarity: 88, specificity: 82, curiosity: 74, promise_fulfilment: 90 },
        },
        {
          style: "direct_benefit",
          title: "Fix the First 48 Hours of Your Free Trial",
          scores: { accuracy: 92, hook_strength: 82, clarity: 88, specificity: 84, curiosity: 72, promise_fulfilment: 90 },
        },
      ],
    },
    {
      id: "S6_unclear_speech",
      best_style: "specific_insight",
      content_type: "explanation",
      misheard_fixes: [{ from: "sacramabulation", to: "circumambulation" }],
      options: [
        {
          style: "specific_insight",
          title: "Why Walking Around a Problem Changes How You Think",
          scores: { accuracy: 93, hook_strength: 86, clarity: 90, specificity: 84, curiosity: 82, promise_fulfilment: 90 },
        },
        {
          style: "curiosity",
          title: "The Old Walking Habit Behind Better Decisions",
          scores: { accuracy: 90, hook_strength: 80, clarity: 86, specificity: 78, curiosity: 84, promise_fulfilment: 86 },
        },
        {
          style: "direct_benefit",
          title: "Use a Short Walk When You Feel Stuck on Work",
          scores: { accuracy: 92, hook_strength: 78, clarity: 90, specificity: 80, curiosity: 70, promise_fulfilment: 88 },
        },
      ],
    },
    {
      id: "S7_uncertain_name",
      best_style: "story",
      content_type: "story",
      misheard_fixes: [], // Uncertain proper name not guessed
      options: [
        {
          style: "story",
          title: "What One Early Mentor Told Him About Pricing",
          scores: { accuracy: 95, hook_strength: 86, clarity: 92, specificity: 84, curiosity: 80, promise_fulfilment: 92 },
        },
        {
          style: "direct_benefit",
          title: "Raise Prices Before Adding More Features",
          scores: { accuracy: 92, hook_strength: 82, clarity: 90, specificity: 82, curiosity: 72, promise_fulfilment: 90 },
        },
        {
          style: "question",
          title: "Are You Undercharging Because You Feel New?",
          scores: { accuracy: 90, hook_strength: 80, clarity: 88, specificity: 78, curiosity: 78, promise_fulfilment: 88 },
        },
      ],
    },
    {
      id: "S8_repetitive_transcript",
      best_style: "strong_opinion",
      content_type: "opinion",
      options: [
        {
          style: "strong_opinion",
          title: "Consistency Beats Motivation Every Single Week",
          scores: { accuracy: 94, hook_strength: 86, clarity: 92, specificity: 82, curiosity: 74, promise_fulfilment: 92 },
        },
        {
          style: "problem_pain",
          title: "Why Waiting to Feel Ready Keeps You Stuck",
          scores: { accuracy: 92, hook_strength: 82, clarity: 88, specificity: 80, curiosity: 76, promise_fulfilment: 90 },
        },
        {
          style: "direct_benefit",
          title: "Show Up on a Schedule Instead of Waiting for Mood",
          scores: { accuracy: 90, hook_strength: 76, clarity: 88, specificity: 78, curiosity: 68, promise_fulfilment: 88 },
        },
      ],
    },
  ];

  const parsed = parseClipTitleBatchResponse({
    titles: scenarios.map((sc) => ({
      id: sc.id,
      misheard_fixes: sc.misheard_fixes ?? [],
      analysis: {
        main_message: "Grounded message",
        strongest_moment: "Strongest moment",
        viewer_payoff: "Clear takeaway",
        content_type: sc.content_type,
      },
      options: sc.options,
      best_style: sc.best_style,
      best_title: sc.options[0]!.title,
    })),
  });

  assert.equal(parsed.size, scenarios.length);
  for (const sc of scenarios) {
    const res = parsed.get(sc.id);
    assert.ok(res, `Expected result for ${sc.id}`);
    assert.equal(res.options.selected_style, sc.best_style);
    assert.equal(res.title, sc.options[0]!.title);
    assert.ok(res.title.length <= CLIP_TITLE_MAX_CHARS);
    assert.equal(getClipTitleCandidates(res.options).length, 3);
    assert.ok(res.analysis?.main_message);
  }
});

test("AI title generation: scenario 9 & 10 — preserves strongest moment near end and splits long transcripts (>6000 chars)", async () => {
  // Scenario 9: 3,500-char transcript with strongest moment at the very end
  // (previously silently truncated at 2,600 chars!)
  const filler = "We talked about everyday operations and weekly team check-ins. ".repeat(55);
  const latePunchline = "At the very end, he revealed that cutting meetings by 80% doubled shipping speed.";
  const mediumLongText = `${filler}${latePunchline}`;
  assert.ok(mediumLongText.length > 2600 && mediumLongText.length < SAFE_DIRECT_CLIP_TITLE_CHARS);

  const prompt = buildClipTitleBatchUserPrompt([{ id: "C1", text: mediumLongText }]);
  assert.ok(
    prompt.includes("cutting meetings by 80% doubled shipping speed"),
    "Prompt must include late strongest moment without 2,600-char truncation",
  );

  // Scenario 10: Long transcript exceeding SAFE_DIRECT_CLIP_TITLE_CHARS (6,000)
  const veryLongText =
    `${"Early background context about starting out in a small garage. ".repeat(110)}` +
    `In the final minute, she explained the exact 3-step pricing rule that ended burnout.`;
  assert.ok(veryLongText.length > SAFE_DIRECT_CLIP_TITLE_CHARS);

  const sections = splitTranscriptForTitleAnalysis(veryLongText, 4200);
  assert.ok(sections.length >= 2, "Long transcript should split into multiple ordered sections");
  assert.equal(sections[0]!.index, 1);
  assert.equal(sections[sections.length - 1]!.index, sections.length);
  assert.ok(
    sections[sections.length - 1]!.text.includes("3-step pricing rule that ended burnout"),
    "Final section must contain the late strongest moment",
  );

  // Verify generateBatchedClipTitles runs section analysis on every section then consolidates
  const seenPrompts: string[] = [];
  const res = await generateBatchedClipTitles({
    groq: {} as never,
    model: "test-model",
    projectId: "proj-long",
    items: [{ id: "L1", text: veryLongText }],
    callGroq: async (_groq, p) => {
      seenPrompts.push(p.userPrompt);
      if (p.userPrompt.startsWith("<section")) {
        const isLast = p.userPrompt.includes(`index="${sections.length}"`);
        return JSON.stringify({
          key_ideas: [isLast ? "3-step pricing rule ended burnout" : "Early garage background"],
          strongest_moment: isLast
            ? "The 3-step pricing rule that ended burnout"
            : "Starting in a small garage",
          evidence_quote: isLast
            ? "the exact 3-step pricing rule that ended burnout"
            : "starting out in a small garage",
          misheard_fixes: [],
        });
      }
      return JSON.stringify({
        titles: [
          {
            id: "L1",
            misheard_fixes: [],
            analysis: {
              main_message: "A 3-step pricing rule ended burnout",
              strongest_moment: "The 3-step pricing rule revealed at the end",
              viewer_payoff: "Learn how pricing stops burnout",
              content_type: "transformation",
            },
            options: [
              {
                style: "transformation",
                title: "The 3-Step Pricing Rule That Ended Her Burnout",
                scores: { accuracy: 96, hook_strength: 90, clarity: 92, specificity: 90, curiosity: 82, promise_fulfilment: 95 },
              },
              {
                style: "direct_benefit",
                title: "How to Price Your Work Without Burning Out",
                scores: { accuracy: 92, hook_strength: 82, clarity: 90, specificity: 82, curiosity: 72, promise_fulfilment: 90 },
              },
              {
                style: "story",
                title: "From a Small Garage to Sustainable Pricing",
                scores: { accuracy: 90, hook_strength: 76, clarity: 86, specificity: 78, curiosity: 70, promise_fulfilment: 86 },
              },
            ],
            best_style: "transformation",
            best_title: "The 3-Step Pricing Rule That Ended Her Burnout",
          },
        ],
      });
    },
    extractJson: (raw) => JSON.parse(raw),
  });

  assert.equal(res.callsMade, sections.length + 1);
  assert.ok(
    seenPrompts[seenPrompts.length - 1]!.includes("3-step pricing rule"),
    "Consolidated title prompt must include findings from the final section",
  );
  assert.equal(
    res.results.get("L1")?.title,
    "The 3-Step Pricing Rule That Ended Her Burnout",
  );

  // Also test buildConsolidatedTitleText helper directly
  const consolidated = buildConsolidatedTitleText([
    { index: 1, total: 2, key_ideas: ["Setup"], strongest_moment: "Hook", evidence_quote: "quote 1" },
    { index: 2, total: 2, key_ideas: ["Payoff"], strongest_moment: "Ending reveal" },
  ]);
  assert.ok(consolidated.includes("[Section 2/2]"));
  assert.ok(consolidated.includes("Ending reveal"));
});

// ============================================================================
// PART B: TITLE EVALUATION — WEIGHTED SCORING & HARD ACCURACY GATE
// ============================================================================

test("Title evaluation: rejects misleading titles even with 100 hook/curiosity scores", () => {
  const misleading = evaluateClipTitleCandidate({
    style: "curiosity",
    title: "How He Made $10 Million Overnight",
    scores: {
      accuracy: 40,
      hook_strength: 100,
      clarity: 95,
      specificity: 90,
      curiosity: 100,
      promise_fulfilment: 30,
      misleading: true,
    },
  });
  assert.equal(misleading.rejected, true);
  assert.equal(misleading.quality_score, 0);

  const truthful = evaluateClipTitleCandidate({
    style: "warning_mistake",
    title: "Why Chasing Fast Revenue Broke Their Cash Flow",
    scores: {
      accuracy: 95,
      hook_strength: 84,
      clarity: 90,
      specificity: 86,
      curiosity: 76,
      promise_fulfilment: 92,
    },
  });
  assert.equal(truthful.rejected, false);
  assert.ok(truthful.quality_score > 80);

  const pick = selectBestTitleCandidate([misleading.candidate, truthful.candidate]);
  assert.equal(pick?.best.title, truthful.candidate.title);
});

test("Title evaluation: penalizes generic templates and does not auto-favor curiosity", () => {
  assert.equal(isVagueTemplateTitle("The Ultimate Guide to Business"), true);
  assert.equal(isVagueTemplateTitle("The Growth Playbook"), true);
  assert.equal(isVagueTemplateTitle("Everything You Need to Know About AI"), true);
  assert.equal(isVagueTemplateTitle("Why 70% of SaaS Trials End on Day Two"), false);

  const parsed = parseClipTitleBatchResponse({
    titles: [
      {
        id: "E1",
        options: [
          {
            style: "curiosity",
            title: "The Ultimate Guide to Mindset Shift",
            scores: { accuracy: 85, hook_strength: 85, clarity: 80, specificity: 40, curiosity: 88, promise_fulfilment: 80, generic: true },
          },
          {
            style: "contrarian",
            title: "Stop Writing Cold Emails Over Four Sentences",
            scores: { accuracy: 94, hook_strength: 88, clarity: 92, specificity: 90, curiosity: 76, promise_fulfilment: 92 },
          },
          {
            style: "story",
            title: "What Happened When He Shortened Every Email",
            scores: { accuracy: 92, hook_strength: 80, clarity: 88, specificity: 82, curiosity: 78, promise_fulfilment: 90 },
          },
        ],
        best_style: "curiosity", // Model tried to pick generic curiosity — evaluator overrides!
      },
    ],
  });

  const res = parsed.get("E1");
  assert.ok(res);
  assert.equal(res.options.selected_style, "contrarian");
  assert.equal(res.title, "Stop Writing Cold Emails Over Four Sentences");
});

// ============================================================================
// PART C: PROJECT-WIDE DEDUPLICATION — EXACT, SEMANTIC & SELECTIVE REGEN
// ============================================================================

test("Deduplication: catches exact and semantic duplicates, preserves locked manual titles, flags only affected clips", () => {
  assert.equal(
    areTitlesSemanticallySimilar("Why Startups Fail Early", "Why Early Startups Are Failing"),
    true,
  );
  assert.equal(
    areTitlesSemanticallySimilar("Mistakes Founders Make With Customers", "The Founder Error Costing Clients"),
    true,
  );
  assert.equal(
    areTitlesSemanticallySimilar("Why Startups Fail Early", "How to Price Your First SaaS Plan"),
    false,
  );

  const opts2: ClipTitleOptions = {
    candidates: [
      { style: "curiosity", title: "Why Early Startups Are Failing", quality_score: 88 },
      { style: "warning_mistake", title: "The Hiring Blunder That Drains Cash", quality_score: 84 },
      { style: "story", title: "How One Bad Hire Cost Six Months", quality_score: 80 },
    ],
    selected_style: "curiosity",
  };

  const opts3AllCollide: ClipTitleOptions = {
    candidates: [
      { style: "curiosity", title: "Why Startups Fail Early", quality_score: 85 },
      { style: "question", title: "Why Do Startups Fail Early?", quality_score: 80 },
    ],
    selected_style: "curiosity",
  };

  const deduped = deduplicateClipTitles([
    { id: "C1", title: "Why Startups Fail Early", options: null },
    { id: "C2", title: "Why Early Startups Are Failing", options: opts2 },
    { id: "C3", title: "Why Startups Fail Early", options: opts3AllCollide },
    { id: "C4", title: "How to Price Your First SaaS Plan", options: null },
    { id: "C5_manual", title: "Why Startups Fail Early", locked: true },
  ]);

  assert.equal(deduped.get("C1")?.changed, false);
  assert.equal(deduped.get("C1")?.needsRegeneration, false);

  // C2 switched cleanly to its second distinct high-scoring candidate without needing regen
  assert.equal(deduped.get("C2")?.changed, true);
  assert.equal(deduped.get("C2")?.title, "The Hiring Blunder That Drains Cash");
  assert.equal(deduped.get("C2")?.needsRegeneration, false);

  // C3 had all candidates collide -> flagged for selective regeneration ONLY
  assert.equal(deduped.get("C3")?.needsRegeneration, true);
  assert.ok(deduped.get("C3")!.avoidTitles.includes("Why Startups Fail Early"));

  // C4 unaffected
  assert.equal(deduped.get("C4")?.changed, false);
  assert.equal(deduped.get("C4")?.needsRegeneration, false);

  // C5 locked manual title never altered
  assert.equal(deduped.get("C5_manual")?.title, "Why Startups Fail Early");
  assert.equal(deduped.get("C5_manual")?.changed, false);
});

// ============================================================================
// PART D: MANUAL TITLE EDITING, VALIDATION, PROTECTION & BACKWARD COMPATIBILITY
// ============================================================================

test("Manual title validation: accepts valid trimmed titles, rejects empty and >72 chars without silent truncation", () => {
  const valid = validateManualClipTitle("   Why   Pricing Beats Discounts  ");
  assert.equal(valid.ok, true);
  if (valid.ok) assert.equal(valid.title, "Why Pricing Beats Discounts");

  const empty = validateManualClipTitle("    ");
  assert.equal(empty.ok, false);

  const exact72 = "a".repeat(72);
  assert.equal(validateManualClipTitle(exact72).ok, true);

  const tooLong73 = "a".repeat(73);
  const res73 = validateManualClipTitle(tooLong73);
  assert.equal(res73.ok, false);

  // Server Zod schema enforces the same 72-char ceiling and all 10 hook styles
  assert.equal(clipUpdateSchema.safeParse({ title: "" }).success, false);
  assert.equal(clipUpdateSchema.safeParse({ title: "   " }).success, false);
  assert.equal(clipUpdateSchema.safeParse({ title: tooLong73 }).success, false);
  assert.equal(clipUpdateSchema.safeParse({ title: "Valid Custom Title" }).success, true);

  for (const style of CLIP_HOOK_STYLES) {
    assert.equal(
      clipUpdateSchema.safeParse({ title_option_style: style }).success,
      true,
      `Schema must accept dynamic hook style ${style}`,
    );
  }
  assert.equal(
    clipUpdateSchema.safeParse({ restore_ai_title: true, title_option_style: "contrarian" }).success,
    true,
  );
  assert.equal(
    clipUpdateSchema.safeParse({ regenerate_title_options: true }).success,
    true,
  );
});

test("Manual-edit & AI-selection protection: survives boundary changes, AI Remix, reprocessing, and concurrent jobs", () => {
  // 1. Boundary change does NOT regenerate a manually edited title
  assert.equal(
    shouldRegenerateClipTitle({
      boundariesChanged: true,
      titleEdited: true,
      titleSource: "manual",
      explicitTitleProvided: false,
    }),
    false,
  );

  // 2. Boundary change does NOT overwrite a deliberate user-selected AI alternative
  assert.equal(
    shouldRegenerateClipTitle({
      boundariesChanged: true,
      titleEdited: false,
      titleSource: "ai_selected",
      explicitTitleProvided: false,
    }),
    false,
  );
  assert.equal(
    isClipTitleProtectedFromAutoOverwrite({ titleEdited: false, titleSource: "ai_selected" }),
    true,
  );

  // 3. Restored AI default CAN regenerate on boundary change
  assert.equal(
    shouldRegenerateClipTitle({
      boundariesChanged: true,
      titleEdited: false,
      titleSource: "ai_default",
      explicitTitleProvided: false,
    }),
    true,
  );
  assert.equal(
    didClipBoundariesChange({
      prevStartSec: 10,
      prevEndSec: 40,
      prevSegments: [{ start_sec: 10, end_sec: 40 }],
      nextStartSec: 12,
      nextEndSec: 40,
      nextSegments: [{ start_sec: 12, end_sec: 40 }],
    }),
    true,
  );

  // 4. Reprocessing / AI Remix preserves manually edited titles on overlapping clips AND keeps unmatched manual drafts
  const reprocess = preserveManualTitlesOnReprocess(
    [
      {
        id: "old-manual-overlap",
        title: "My Handcrafted Title",
        start_sec: 10,
        end_sec: 45,
        title_edited: true,
        title_source: "manual",
      },
      {
        id: "old-manual-unique",
        title: "Keep This Unique Manual Clip",
        start_sec: 200,
        end_sec: 235,
        title_edited: true,
        title_source: "manual",
      },
      {
        id: "old-ai-default",
        title: "Old AI Title",
        start_sec: 80,
        end_sec: 110,
        title_edited: false,
        title_source: "ai_default",
      },
    ],
    [
      { title: "New AI Title 1", start_sec: 11, end_sec: 46 },
      { title: "New AI Title 2", start_sec: 80, end_sec: 112 },
    ],
  );

  assert.equal(reprocess.updatedNewClips[0]!.title, "My Handcrafted Title");
  assert.equal(reprocess.updatedNewClips[0]!.title_edited, true);
  assert.equal(reprocess.updatedNewClips[0]!.title_source, "manual");
  assert.equal(reprocess.updatedNewClips[1]!.title, "New AI Title 2");
  assert.equal(reprocess.protectedDraftIdsToKeep.has("old-manual-unique"), true);
  assert.equal(reprocess.protectedDraftIdsToKeep.has("old-ai-default"), false);

  // 5. Concurrent edit / stale job conflict detection on "title" domain
  const domains = getClipPatchDomains({ restore_ai_title: true });
  assert.deepEqual(domains, ["title"]);
  const regenDomains = getClipPatchDomains({ regenerate_title_options: true });
  assert.deepEqual(regenDomains, ["title"]);

  const bumped = bumpClipFieldVersions({ title: 1, segments: 2 }, ["title"]);
  assert.equal(bumped.title, 2);
  const staleWrite = checkClipFieldVersionConflict(bumped, { title: 1 }, ["title"]);
  assert.equal(staleWrite.conflict, true);
  assert.deepEqual(staleWrite.conflictingFields, ["title"]);
});

test("Backward compatibility & export authority: legacy 3-style records and edit timeline", () => {
  // Older saved clip with only legacy curiosity/direct_benefit/story fields
  const legacyOptions: ClipTitleOptions = {
    curiosity: "Why He Quit After Year One",
    direct_benefit: "How to Know When to Pivot",
    story: "The Day He Walked Away From His Agency",
    selected_style: "story",
  };
  const candidates = getClipTitleCandidates(legacyOptions);
  assert.equal(candidates.length, 3);
  assert.equal(getTitleForStyle(legacyOptions), "The Day He Walked Away From His Agency");
  assert.equal(getTitleForStyle(legacyOptions, "direct_benefit"), "How to Know When to Pivot");

  // normalizeClipEditData preserves title_options, title_edited, and title_source
  const normalized = normalizeClipEditData({
    raw: {
      title_options: legacyOptions,
      title_edited: true,
      title_source: "manual",
    },
    startSec: 5,
    endSec: 35,
  });
  assert.equal(normalized.title_edited, true);
  assert.equal(normalized.title_source, "manual");
  assert.equal(normalized.title_options?.selected_style, "story");

  // Export timeline uses the authoritative saved clip.title
  const timeline = buildProjectEditTimeline({
    source: { original: "orig.mp4", proxy: "proxy.mp4", fps: 30, duration_sec: 120, width: 1920, height: 1080 },
    words: [{ w: "Hello", s: 5, e: 5.5 }],
    clips: [
      {
        id: "clip-1",
        title: "Authoritative Manual Title",
        start_sec: 5,
        end_sec: 35,
        edit_data: normalized,
      },
    ],
  });
  assert.equal(timeline.clips[0]!.title, "Authoritative Manual Title");
});

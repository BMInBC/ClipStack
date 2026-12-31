import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import type Groq from "groq-sdk";
import type { WordToken } from "@clipstack/shared";
import { COLLECTIONS, creditCounterKey } from "@clipstack/shared/firestore";
import { transcriptBlobKey } from "@clipstack/shared/storage";
import { installInMemoryFirestore } from "./mock-firestore.js";
import {
  checkAndChargeProjectAnalysisCredits,
  InsufficientCreditsError,
  MissingDurationError,
  refundProjectAnalysisCredits,
  requirePositiveDurationSec,
} from "../src/credits.js";
import {
  buildSnappedMomentExcerpt,
  extractJsonObject,
  processAnalyzeJob,
  replaceDraftClipsTransactionally,
  snapSegmentsToWordBoundaries,
} from "../src/processors/analyze.js";
import { runClippingPipelineV2 } from "../src/processors/pipeline-v2.js";
import { processRemixJob } from "../src/processors/remix.js";

function makeWords(sentences: string[], startSec = 0, wordDur = 0.45, gap = 0.7): WordToken[] {
  const words: WordToken[] = [];
  let t = startSec;
  for (const s of sentences) {
    for (const raw of s.split(/\s+/)) {
      words.push({
        w: raw,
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
  return words;
}

/**
 * Minimal in-memory fake Postgres pool supporting transactions, row locking
 * serialization (matching FOR UPDATE + pg_advisory_xact_lock), projects,
 * users, credit_ledger, clips, and transcripts.
 */
interface FakeDbState {
  user: {
    id: string;
    email: string;
    plan_tier: string;
    extra_seats: number;
    monthly_sec_used: number;
  };
  project: {
    id: string;
    user_id: string;
    team_id: string | null;
    title: string;
    lens: string;
    custom_prompt: string | null;
    duration_sec: string | null;
    status: string;
    error_message: string | null;
    progress_label?: string | null;
    analysis_credits_charged: number;
    analysis_charged_at: string | null;
  };
  extraProjects?: Record<string, FakeDbState["project"]>;
  ledger: Array<{
    user_id: string;
    team_id: string | null;
    project_id: string | null;
    amount: number;
    reason: string;
    period_key: string;
    created_at: Date;
  }>;
  clips: Array<{
    id: string;
    project_id: string;
    title: string;
    status: string;
    start_sec: number;
    end_sec: number;
  }>;
  writtenAssetsCount: number;
  failInsertOnIndex?: number;
  advisoryLocks: string[];
  queryLog: string[];
  txChain: Promise<void>;
}

function installFakePool(state: FakeDbState) {
  const fs = installInMemoryFirestore();
  fs.seedDoc(COLLECTIONS.users, state.user.id, { ...state.user });
  fs.seedDoc(COLLECTIONS.projects, state.project.id, {
    ...state.project,
    duration_sec:
      state.project.duration_sec !== null ? Number(state.project.duration_sec) : null,
    clip_count: state.clips.filter((c) => c.project_id === state.project.id).length,
  });
  for (const [id, proj] of Object.entries(state.extraProjects ?? {})) {
    fs.seedDoc(COLLECTIONS.projects, id, {
      ...proj,
      duration_sec: proj.duration_sec !== null ? Number(proj.duration_sec) : null,
      clip_count: state.clips.filter((c) => c.project_id === id).length,
    });
  }
  for (const c of state.clips) {
    fs.seedDoc(COLLECTIONS.clips, c.id, { ...c });
  }
  state.ledger.forEach((l, i) => {
    fs.seedDoc(COLLECTIONS.creditLedger, `seed-l-${i}`, {
      ...l,
      created_at: l.created_at instanceof Date ? l.created_at.toISOString() : String(l.created_at),
    });
  });
  if (state.failInsertOnIndex !== undefined) {
    fs.failOnSet?.(COLLECTIONS.clips, state.failInsertOnIndex);
  }

  const sync = () => {
    const p = fs.getDoc(COLLECTIONS.projects, state.project.id);
    if (p) {
      Object.assign(state.project, {
        ...p,
        duration_sec:
          p.duration_sec !== null && p.duration_sec !== undefined
            ? String(p.duration_sec)
            : null,
      });
    }
    const u = fs.getDoc(COLLECTIONS.users, state.user.id);
    if (u) Object.assign(state.user, u);
    state.clips = fs.listDocs(COLLECTIONS.clips) as unknown as FakeDbState["clips"];
    state.ledger = fs.listDocs(COLLECTIONS.creditLedger) as unknown as FakeDbState["ledger"];
  };

  return { fs, sync };
}

function makeBaseState(overrides?: Partial<FakeDbState>): FakeDbState {
  return {
    user: {
      id: "user-1",
      email: "creator@example.com",
      plan_tier: "free", // 30 monthly credits
      extra_seats: 0,
      monthly_sec_used: 0,
    },
    project: {
      id: "proj-1",
      user_id: "user-1",
      team_id: null,
      title: "Test Video",
      lens: "actionable_tip",
      custom_prompt: null,
      duration_sec: "600",
      status: "analyzing",
      error_message: null,
      analysis_credits_charged: 0,
      analysis_charged_at: null,
    },
    ledger: [],
    clips: [],
    writtenAssetsCount: 3,
    advisoryLocks: [],
    queryLog: [],
    txChain: Promise.resolve(),
    ...overrides,
  };
}

describe("Clipping Reliability & Billing Fixes", () => {
  beforeEach(() => {
    // Nothing persistent across tests; each test installs its own fake pool if needed.
  });

  it("treats malformed JSON / missing candidates array as a parse failure, never empty success", async () => {
    const words = makeWords(
      Array.from({ length: 12 }, (_, i) => `Sentence ${i + 1} explains an important lesson clearly.`),
    );
    const res = await runClippingPipelineV2({
      groq: {} as Groq,
      model: "mock-model",
      projectId: "p-bad-json",
      projectTitle: "Bad JSON Test",
      lens: "actionable_tip",
      customPrompt: null,
      words,
      durationSec: 100,
      callGroq: async () => `{"wrong_key": []}`,
      extractJson: extractJsonObject,
    }).catch((e) => e as Error);

    assert.ok(res instanceof Error, "Expected malformed JSON to throw when all sections fail");
    assert.match(res.message, /Malformed extraction JSON/i);
  });

  it("throws when all sections fail and marks partial/parseOrCallError when one section fails with no clips", async () => {
    const longSentences = Array.from(
      { length: 95 },
      (_, i) => `Long transcript sentence ${i + 1} describes practical steps for consistent creative execution every week.`,
    );
    const words = makeWords(longSentences, 0, 0.4, 0.4);
    const dur = words[words.length - 1]!.e;

    // All sections fail -> throws
    await assert.rejects(
      () =>
        runClippingPipelineV2({
          groq: {} as Groq,
          model: "mock",
          projectId: "p-all-fail",
          projectTitle: "All Fail",
          lens: "actionable_tip",
          customPrompt: null,
          words,
          durationSec: dur,
          callGroq: async () => {
            throw new Error("Upstream 503");
          },
          extractJson: extractJsonObject,
        }),
      /503/,
    );

    // One section fails, other returns [] -> partial=true, parseOrCallError=true, 0 clips
    let callNum = 0;
    const oneFailed = await runClippingPipelineV2({
      groq: {} as Groq,
      model: "mock",
      projectId: "p-one-fail",
      projectTitle: "One Fail",
      lens: "actionable_tip",
      customPrompt: null,
      words,
      durationSec: dur,
      callGroq: async () => {
        callNum += 1;
        if (callNum <= 2) {
          throw new Error("Timeout on chunk 1");
        }
        return JSON.stringify({ candidates: [] });
      },
      extractJson: extractJsonObject,
    });
    assert.equal(oneFailed.selectedClips.length, 0);
    assert.equal(oneFailed.partial, true);
    assert.equal(oneFailed.parseOrCallError, true);
  });

  it("returns no clips and partial=false when every section succeeds with no matches", async () => {
    const words = makeWords(
      Array.from({ length: 12 }, (_, i) => `Talk sentence ${i + 1} covers casual banter.`),
    );
    const res = await runClippingPipelineV2({
      groq: {} as Groq,
      model: "mock",
      projectId: "p-none",
      projectTitle: "No Matches",
      lens: "actionable_tip",
      customPrompt: null,
      words,
      durationSec: 120,
      callGroq: async () => JSON.stringify({ candidates: [] }),
      extractJson: extractJsonObject,
    });
    assert.equal(res.selectedClips.length, 0);
    assert.equal(res.partial, false);
    assert.equal(res.parseOrCallError, false);
  });

  it("finds a match only at the very end of a long video and sends full moment text to remix", async () => {
    const sentences = Array.from(
      { length: 240 },
      (_, i) =>
        `Thought number ${i + 1} gives creators clear advice about building habits and finishing meaningful work every single day without burnout.`,
    );
    const words = makeWords(sentences, 0, 0.35, 0.35);
    const dur = words[words.length - 1]!.e;
    const seenRemixPrompts: string[] = [];

    const res = await runClippingPipelineV2({
      groq: {} as Groq,
      model: "mock",
      projectId: "p-late-match",
      projectTitle: "Long Video Late Match",
      lens: "actionable_tip",
      customPrompt: null,
      words,
      durationSec: dur,
      minClipSec: 10,
      maxClipSec: 120,
      minRemixTotalSec: 20,
      maxRemixTotalSec: 120,
      allowRemixOverlapWithSingles: true,
      callGroq: async (_groq, params) => {
        if (params.systemPrompt.includes("strict second editor")) {
          const ids = [...params.userPrompt.matchAll(/--- ((?:C|RMX)\d+)/g)].map((m) => m[1]!);
          return JSON.stringify({
            results: ids.map((id) => ({
              candidate_id: id,
              verdict: "keep",
              hook: 4,
              standalone: 4,
              payoff: 5,
              relevance: 5,
              best_platform: "tiktok",
              reason: "Strong late payoff.",
            })),
          });
        }
        if (params.systemPrompt.includes("Build highlight remixes ONLY when")) {
          seenRemixPrompts.push(params.userPrompt);
          const ids = [...params.userPrompt.matchAll(/^(M\d+) \(\d+s\)/gm)].map((m) => m[1]!);
          if (ids.length >= 2) {
            return JSON.stringify({
              remixes: [
                {
                  title: "End Remix",
                  why: "Complete ending",
                  cuts: [
                    { moment_id: ids[1]!, role: "hook" },
                    { moment_id: ids[0]!, role: "payoff" },
                  ],
                },
              ],
            });
          }
          return JSON.stringify({ remixes: [] });
        }
        if (params.systemPrompt.includes("strict editor reviewing stitched multi-cut highlight remixes")) {
          const rIds = [...params.userPrompt.matchAll(/^--- (R\d+)/gm)].map((m) => m[1]!);
          return JSON.stringify({
            reviews: rIds.map((id) => ({
              remix_id: id,
              verdict: "keep",
              single_idea: true,
              reason: "Coherent ending.",
            })),
          });
        }
        if (params.systemPrompt.includes("checking whether each standalone clip stops TOO EARLY")) {
          return JSON.stringify({ adjustments: [] });
        }
        // Extract stage: return a match ONLY in the final section (where S0235-S0240 live)
        if (params.userPrompt.includes("S0235") && params.userPrompt.includes("S0240")) {
          return JSON.stringify({
            candidates: [
              {
                start_id: "S0235",
                end_id: "S0240",
                topic_ids: [],
                title: "Final Lesson at End",
                why: "Payoff at the very end",
                opening_quote: "Thought number 235",
              },
              {
                start_id: "S0220",
                end_id: "S0226",
                topic_ids: [],
                title: "Second Late Lesson",
                why: "Pairs with ending",
                opening_quote: "Thought number 220",
              },
            ],
          });
        }
        return JSON.stringify({ candidates: [] });
      },
      extractJson: extractJsonObject,
    });

    assert.equal(res.selectedClips.length, 2);
    assert.ok(res.selectedClips.some((c) => c.title === "Final Lesson at End"));
    assert.ok(seenRemixPrompts.length >= 1);
    // Remix prompt uses numbered IDs without timestamps and includes full ending text of S0240
    assert.match(seenRemixPrompts[0]!, /^M1 \(\d+s\)/m);
    assert.ok(!/\d+:\d{2}/.test(seenRemixPrompts[0]!));
    assert.ok(seenRemixPrompts[0]!.includes("Thought number 240"));
    assert.ok(!seenRemixPrompts[0]!.includes("..."));
    // Out-of-order hook -> payoff order preserved in returned remix segments
    assert.equal(res.remixes.length, 1);
    assert.deepEqual(
      res.remixes[0]!.cuts.map((c) => c.role),
      ["hook", "payoff"],
    );
    assert.ok(res.remixes[0]!.segments[0]!.start_sec > res.remixes[0]!.segments[1]!.start_sec);
  });

  it("drops invalid remixes in code and rejects unclear/meaning-changing remixes in the second review call", async () => {
    // 3 distinct moments (~20s each) so any 2 = ~40s (in 35..95s)
    const blockA = Array.from({ length: 8 }, (_, i) => `Hook alpha sentence ${i + 1} explains the main promise cleanly.`);
    const blockB = Array.from({ length: 8 }, (_, i) => `Support beta sentence ${i + 1} breaks down the practical proof step.`);
    const blockC = Array.from({ length: 8 }, (_, i) => `Payoff gamma sentence ${i + 1} delivers the final takeaway clearly.`);
    const filler = Array.from({ length: 12 }, (_, i) => `Transition filler sentence ${i + 1} separates each section distinctly.`);
    const words = makeWords([...blockA, ...filler, ...blockB, ...filler, ...blockC], 0, 0.35, 0.3);
    const dur = words[words.length - 1]!.e;

    const seenReviewPrompts: string[] = [];
    const res = await runClippingPipelineV2({
      groq: {} as Groq,
      model: "mock",
      projectId: "p-remix-review",
      projectTitle: "Remix Review Test",
      lens: "actionable_tip",
      customPrompt: null,
      words,
      durationSec: dur,
      minClipSec: 10,
      maxClipSec: 40,
      minRemixTotalSec: 35,
      maxRemixTotalSec: 95,
      allowRemixOverlapWithSingles: true,
      callGroq: async (_groq, params) => {
        if (params.systemPrompt.includes("strict second editor")) {
          const ids = [...params.userPrompt.matchAll(/--- ((?:C|RMX)\d+)/g)].map((m) => m[1]!);
          return JSON.stringify({
            results: ids.map((id) => ({
              candidate_id: id,
              verdict: "keep",
              hook: 4,
              standalone: 4,
              payoff: 4,
              relevance: 4,
              best_platform: "youtube_shorts",
              reason: "Solid.",
            })),
          });
        }
        if (params.systemPrompt.includes("Build highlight remixes ONLY when")) {
          return JSON.stringify({
            remixes: [
              // Invalid role order -> MUST be dropped in code
              {
                title: "Bad Roles",
                why: "Should drop",
                cuts: [
                  { moment_id: "M1", role: "support" },
                  { moment_id: "M2", role: "payoff" },
                ],
              },
              // Invalid single cut -> MUST be dropped in code
              {
                title: "Single Cut",
                why: "Should drop",
                cuts: [{ moment_id: "M1", role: "hook" }],
              },
              // Valid structure (out of order: M3 hook -> M1 payoff), rejected by 2nd call
              {
                title: "Unclear Meaning Remix",
                why: "Will be rejected by reviewer",
                cuts: [
                  { moment_id: "M3", role: "hook" },
                  { moment_id: "M1", role: "payoff" },
                ],
              },
              // Valid structure (out of order: M3 hook -> M2 payoff), kept by 2nd call
              {
                title: "Coherent Out-Of-Order Remix",
                why: "Strong hook and payoff",
                cuts: [
                  { moment_id: "M3", role: "hook" },
                  { moment_id: "M2", role: "payoff" },
                ],
              },
            ],
          });
        }
        if (params.systemPrompt.includes("strict editor reviewing stitched multi-cut highlight remixes")) {
          seenReviewPrompts.push(params.userPrompt);
          return JSON.stringify({
            reviews: [
              { remix_id: "R1", verdict: "reject", single_idea: false, reason: "Transition changes meaning" },
              { remix_id: "R2", verdict: "keep", single_idea: true, reason: "Flows cleanly" },
            ],
          });
        }
        if (params.systemPrompt.includes("checking whether each standalone clip stops TOO EARLY")) {
          return JSON.stringify({ adjustments: [] });
        }
        // Extract 3 non-overlapping moments: S0001-S0007, S0021-S0027, S0041-S0047
        const cands: unknown[] = [];
        if (params.userPrompt.includes("S0001") && params.userPrompt.includes("S0007")) {
          cands.push({ start_id: "S0001", end_id: "S0007", topic_ids: [], title: "Alpha", why: "a" });
        }
        if (params.userPrompt.includes("S0021") && params.userPrompt.includes("S0027")) {
          cands.push({ start_id: "S0021", end_id: "S0027", topic_ids: [], title: "Beta", why: "b" });
        }
        if (params.userPrompt.includes("S0041") && params.userPrompt.includes("S0047")) {
          cands.push({ start_id: "S0041", end_id: "S0047", topic_ids: [], title: "Gamma", why: "c" });
        }
        return JSON.stringify({ candidates: cands });
      },
      extractJson: extractJsonObject,
    });

    // Only the 2 structurally valid remixes reached the review call (Bad Roles & Single Cut dropped in code)
    assert.equal(seenReviewPrompts.length, 1);
    assert.ok(seenReviewPrompts[0]!.includes("Unclear Meaning Remix"));
    assert.ok(seenReviewPrompts[0]!.includes("Coherent Out-Of-Order Remix"));
    assert.ok(!seenReviewPrompts[0]!.includes("Bad Roles"));
    assert.ok(!seenReviewPrompts[0]!.includes("Single Cut"));
    assert.ok(seenReviewPrompts[0]!.includes("[Cut 1 - HOOK]"));
    assert.ok(seenReviewPrompts[0]!.includes("[Cut 2 - PAYOFF]"));

    // Only R2 survived the second model call; play order stays [M3 hook, M2 payoff]
    assert.equal(res.remixes.length, 1);
    assert.equal(res.remixes[0]!.title, "Coherent Out-Of-Order Remix");
    assert.ok(res.remixes[0]!.segments[0]!.start_sec > res.remixes[0]!.segments[1]!.start_sec);
  });

  it("never falls back to a single-cut clip in mix mode and throws 'couldn't build a remix from this video'", async () => {
    const state = makeBaseState();
    const blockA = Array.from({ length: 8 }, (_, i) => `Idea one sentence ${i + 1} gives solid standalone guidance.`);
    const blockB = Array.from({ length: 8 }, (_, i) => `Idea two sentence ${i + 1} gives another clear perspective.`);
    const words = makeWords([...blockA, ...blockB], 0, 0.35, 0.3);
    state.project.duration_sec = String(Math.ceil(words[words.length - 1]!.e));
    const { fs, sync } = installFakePool(state);
    const tKey = transcriptBlobKey("proj-1");
    fs.setBlob(tKey, { full_text: "", words });
    fs.seedDoc(COLLECTIONS.transcripts, "proj-1", { project_id: "proj-1", words_r2_key: tKey, word_count: words.length });

    const prevMock = process.env.DEV_MOCK_AI;
    process.env.DEV_MOCK_AI = "false";
    try {
      await assert.rejects(
        () =>
          processRemixJob(
            { projectId: "proj-1", prompt: "Combine the best parts", mode: "mix" },
            {
              callGroq: async (_groq, params) => {
                if (params.systemPrompt.includes("Extract the distinct requested clip topics")) {
                  return JSON.stringify({ topics: [] });
                }
                if (params.systemPrompt.includes("strict second editor")) {
                  const ids = [...params.userPrompt.matchAll(/--- (C\d+)/g)].map((m) => m[1]!);
                  return JSON.stringify({
                    results: ids.map((id) => ({
                      candidate_id: id,
                      verdict: "keep",
                      hook: 4,
                      standalone: 4,
                      payoff: 4,
                      relevance: 4,
                      best_platform: "tiktok",
                      reason: "Good single clip.",
                    })),
                  });
                }
                if (params.systemPrompt.includes("Build highlight remixes by combining")) {
                  // Model returns empty remixes (or only invalid single-cut remixes)
                  return JSON.stringify({ remixes: [] });
                }
                return JSON.stringify({
                  candidates: [
                    { start_id: "S0001", end_id: "S0008", topic_ids: [], title: "Clip 1", why: "w" },
                    { start_id: "S0009", end_id: "S0016", topic_ids: [], title: "Clip 2", why: "w" },
                  ],
                });
              },
            },
          ),
        (err: Error) => err.message === "couldn't build a remix from this video",
      );
      sync();
      assert.equal(state.clips.length, 0);
    } finally {
      if (prevMock !== undefined) process.env.DEV_MOCK_AI = prevMock;
    }
  });

  it("returns [] on invalid segments and keeps full text in buildSnappedMomentExcerpt", () => {
    const words = makeWords([
      "Opening sentence that should never be returned for invalid segments.",
      "Second sentence adds extra words so the combined excerpt exceeds four hundred and twenty characters easily when repeated multiple times with realistic spoken pacing and natural punctuation for testing.",
      "Third sentence keeps expanding the transcript past the old four hundred and twenty character shortening limit so we prove that the real ending of the spoken thought stays intact without ellipsis truncation.",
      "Fourth sentence ends with a decisive final takeaway word BANANA_END.",
    ]);
    assert.deepEqual(
      snapSegmentsToWordBoundaries(words, [{ start_sec: 10, end_sec: 5 }]),
      [],
    );
    assert.deepEqual(
      snapSegmentsToWordBoundaries(words, [{ start_sec: Number.NaN, end_sec: 10 }]),
      [],
    );

    const excerptRes = buildSnappedMomentExcerpt(words, 0, words[words.length - 1]!.e);
    assert.ok(excerptRes.excerpt.length > 420);
    assert.ok(excerptRes.excerpt.includes("BANANA_END."));
    assert.ok(!excerptRes.excerpt.includes(" ... "));
  });

  it("keeps far-apart single-mode selections as separate clips (never joins first start to last end)", async () => {
    const sentences = Array.from(
      { length: 40 },
      (_, i) => `Section ${i + 1} explores topic ${i * 7 + 3} using a unique framework and case study ${i + 100}.`,
    );
    const words = makeWords(sentences, 0, 0.4, 0.4);
    const dur = words[words.length - 1]!.e;

    const res = await runClippingPipelineV2({
      groq: {} as Groq,
      model: "mock",
      projectId: "p-single-far",
      projectTitle: "Single Mode Far Apart",
      lens: "custom_prompt",
      customPrompt: "Idea 1 and Idea 35",
      words,
      durationSec: dur,
      skipRemixStage: true,
      maxRemixes: 0,
      minClipSec: 8,
      callGroq: async (_groq, params) => {
        if (params.systemPrompt.includes("Extract the distinct requested clip topics")) {
          return JSON.stringify({ topics: [{ id: "T1", label: "Idea 1" }, { id: "T2", label: "Idea 35" }] });
        }
        if (params.systemPrompt.includes("strict second editor")) {
          const ids = [...params.userPrompt.matchAll(/--- (C\d+)/g)].map((m) => m[1]!);
          return JSON.stringify({
            results: ids.map((id) => ({
              candidate_id: id,
              verdict: "keep",
              hook: 5,
              standalone: 5,
              payoff: 5,
              relevance: 5,
              best_platform: "youtube_shorts",
              reason: "Clear standalone.",
            })),
          });
        }
        const cands: unknown[] = [];
        if (params.userPrompt.includes("S0001") && params.userPrompt.includes("S0004")) {
          cands.push({ start_id: "S0001", end_id: "S0004", topic_ids: ["T1"], title: "Early", why: "early" });
        }
        if (params.userPrompt.includes("S0035") && params.userPrompt.includes("S0038")) {
          cands.push({ start_id: "S0035", end_id: "S0038", topic_ids: ["T2"], title: "Late", why: "late" });
        }
        return JSON.stringify({ candidates: cands });
      },
      extractJson: extractJsonObject,
    });

    assert.equal(res.selectedClips.length, 2);
    assert.ok(res.selectedClips[1]!.startSec - res.selectedClips[0]!.endSec > 60);
  });

  it("rolls back failed clip insert keeping old drafts, completed clips, and written_assets intact", async () => {
    const state = makeBaseState({
      clips: [
        { id: "old-draft", project_id: "proj-1", title: "Old Draft", status: "draft", start_sec: 1, end_sec: 10 },
        { id: "exported", project_id: "proj-1", title: "Completed Clip", status: "completed", start_sec: 20, end_sec: 40 },
      ],
      failInsertOnIndex: 1,
    });
    const { sync } = installFakePool(state);

    // Empty replacements must NOT delete existing drafts
    const insertedEmpty = await replaceDraftClipsTransactionally("proj-1", []);
    sync();
    assert.equal(insertedEmpty, 0);
    assert.equal(state.clips.length, 2);

    // Failure on 2nd insert rolls back DELETE of old draft AND 1st insert
    await assert.rejects(
      () =>
        replaceDraftClipsTransactionally("proj-1", [
          { title: "New 1", hook_reason: "r1", start_sec: 5, end_sec: 25, segments: [{ start_sec: 5, end_sec: 25 }], edit_data: {} as never },
          { title: "New 2", hook_reason: "r2", start_sec: 30, end_sec: 50, segments: [{ start_sec: 30, end_sec: 50 }], edit_data: {} as never },
        ]),
      /Simulated clip insert failure/,
    );
    sync();
    assert.deepEqual(
      state.clips.map((c) => c.id),
      ["old-draft", "exported"],
    );
    assert.equal(state.writtenAssetsCount, 3);
  });

  it("refunds idempotently on double refund, reverses monthly_sec_used in same period, and ignores non-empty clips", async () => {
    const state = makeBaseState();
    const { fs, sync } = installFakePool(state);

    const charged = await checkAndChargeProjectAnalysisCredits("proj-1", 600);
    sync();
    assert.equal(charged.charged, 10);
    assert.equal(state.user.monthly_sec_used, 600);
    assert.equal(state.project.analysis_credits_charged, 10);

    // First refund succeeds
    const r1 = await refundProjectAnalysisCredits("proj-1");
    sync();
    assert.equal(r1.refunded, 10);
    assert.equal(r1.alreadyRefunded, false);
    assert.equal(state.project.analysis_credits_charged, 0);
    assert.equal(state.project.analysis_charged_at, null);
    assert.equal(state.user.monthly_sec_used, 0);
    assert.equal(
      state.ledger.filter((l) => l.reason === "analysis_refund").length,
      1,
    );

    // Second refund is a no-op (idempotent)
    const r2 = await refundProjectAnalysisCredits("proj-1");
    sync();
    assert.equal(r2.refunded, 0);
    assert.equal(r2.alreadyRefunded, true);
    assert.equal(
      state.ledger.filter((l) => l.reason === "analysis_refund").length,
      1,
    );

    // Atomic counter doc returns 0 net usage after refund
    const ck = creditCounterKey({
      kind: "user",
      userId: "user-1",
      periodKey: state.ledger[0]!.period_key,
    });
    assert.equal(fs.getDoc(COLLECTIONS.creditUsageCounters, ck)?.used, 0);

    // Re-charge and add a clip -> refund must be skipped (has_clips)
    await checkAndChargeProjectAnalysisCredits("proj-1", 600);
    fs.seedDoc(COLLECTIONS.clips, "c1", { project_id: "proj-1", title: "Clip", status: "draft", start_sec: 0, end_sec: 30 });
    const rWithClip = await refundProjectAnalysisCredits("proj-1");
    sync();
    assert.equal(rWithClip.refunded, 0);
    assert.equal(rWithClip.reason, "has_clips");
    assert.equal(state.project.analysis_credits_charged, 10);
  });

  it("serializes two concurrent charges for different projects with pg_advisory_xact_lock to prevent overspending", async () => {
    const state = makeBaseState({
      user: {
        id: "user-1",
        email: "creator@example.com",
        plan_tier: "free", // 30 credits total
        extra_seats: 0,
        monthly_sec_used: 0,
      },
      project: {
        id: "proj-a",
        user_id: "user-1",
        team_id: null,
        title: "A",
        lens: "actionable_tip",
        custom_prompt: null,
        duration_sec: "1200", // 20 credits
        status: "analyzing",
        error_message: null,
        analysis_credits_charged: 0,
        analysis_charged_at: null,
      },
      extraProjects: {
        "proj-b": {
          id: "proj-b",
          user_id: "user-1",
          team_id: null,
          title: "B",
          lens: "actionable_tip",
          custom_prompt: null,
          duration_sec: "1200", // 20 credits
          status: "analyzing",
          error_message: null,
          analysis_credits_charged: 0,
          analysis_charged_at: null,
        },
      },
    });
    const { sync } = installFakePool(state);

    // Two distinct projects charging 20 credits each against a 30-credit Free pool
    const settled = await Promise.allSettled([
      checkAndChargeProjectAnalysisCredits("proj-a", 1200),
      checkAndChargeProjectAnalysisCredits("proj-b", 1200),
    ]);
    sync();

    const fulfilled = settled.filter(
      (r): r is PromiseFulfilledResult<{ charged: number; alreadyCharged: boolean }> =>
        r.status === "fulfilled",
    );
    const rejected = settled.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    assert.equal(fulfilled.length, 1);
    assert.equal(fulfilled[0]!.value.charged, 20);
    assert.equal(rejected.length, 1);
    assert.ok(rejected[0]!.reason instanceof InsufficientCreditsError);
    assert.equal(state.ledger.length, 1);
  });

  it("fails before charging when media duration is missing or invalid (never defaults to 60s)", async () => {
    assert.throws(() => requirePositiveDurationSec(null, "test"), MissingDurationError);
    assert.throws(() => requirePositiveDurationSec(0, "test"), MissingDurationError);
    assert.throws(() => requirePositiveDurationSec("-5", "test"), MissingDurationError);

    const state = makeBaseState();
    state.project.duration_sec = null;
    installFakePool(state);

    await assert.rejects(
      () => checkAndChargeProjectAnalysisCredits("proj-1"),
      MissingDurationError,
    );
    assert.equal(state.ledger.length, 0);
    assert.equal(state.project.analysis_credits_charged, 0);
  });

  it("does not refund between automatic retries (isFinalAttempt=false), and refunds on final failure", async () => {
    const state = makeBaseState();
    state.project.analysis_credits_charged = 10;
    state.project.analysis_charged_at = new Date().toISOString();
    state.user.monthly_sec_used = 600;
    state.ledger.push({
      user_id: "user-1",
      team_id: null,
      project_id: "proj-1",
      amount: -10,
      reason: "project_analysis",
      period_key: `${new Date().getUTCFullYear()}-${String(new Date().getUTCMonth() + 1).padStart(2, "0")}`,
      created_at: new Date(),
    });
    const { fs, sync } = installFakePool(state);
    const tKey = transcriptBlobKey("proj-1");
    fs.setBlob(tKey, { full_text: "hello", words: makeWords(["Hello world."]) });
    fs.seedDoc(COLLECTIONS.transcripts, "proj-1", { project_id: "proj-1", words_r2_key: tKey, word_count: 2 });

    const prevKey = process.env.GROQ_API_KEY;
    const prevMock = process.env.DEV_MOCK_AI;
    delete process.env.GROQ_API_KEY;
    process.env.DEV_MOCK_AI = "false";
    try {
      // Attempt 1 (not final): throws, does NOT refund
      await assert.rejects(() => processAnalyzeJob({ projectId: "proj-1" }, { isFinalAttempt: false }));
      sync();
      assert.equal(state.project.analysis_credits_charged, 10);

      // Final attempt: throws AND refunds
      await assert.rejects(() => processAnalyzeJob({ projectId: "proj-1" }, { isFinalAttempt: true }));
      sync();
      assert.equal(state.project.analysis_credits_charged, 0);
      assert.equal(state.user.monthly_sec_used, 0);
    } finally {
      if (prevKey !== undefined) process.env.GROQ_API_KEY = prevKey;
      if (prevMock !== undefined) process.env.DEV_MOCK_AI = prevMock;
    }
  });

  it("keeps the charge when every section succeeds with no matches", async () => {
    const state = makeBaseState();
    const { fs, sync } = installFakePool(state);

    const words = makeWords(
      Array.from({ length: 12 }, (_, i) => `Casual chat line ${i + 1} with no strong clips.`),
    );
    const tKey = transcriptBlobKey("proj-1");
    fs.setBlob(tKey, { full_text: "chat", words });
    fs.seedDoc(COLLECTIONS.transcripts, "proj-1", { project_id: "proj-1", words_r2_key: tKey, word_count: words.length });

    const prevMock = process.env.DEV_MOCK_AI;
    process.env.DEV_MOCK_AI = "false";
    try {
      await processAnalyzeJob(
        { projectId: "proj-1" },
        {
          isFinalAttempt: true,
          callGroq: async () => JSON.stringify({ candidates: [] }),
        },
      );
      sync();
      assert.equal(state.project.status, "ready");
      assert.equal(state.project.progress_label, "no clips found");
      assert.equal(state.project.analysis_credits_charged, 10);
      assert.equal(state.user.monthly_sec_used, 600);
      assert.equal(
        state.ledger.filter((l) => l.reason === "analysis_refund").length,
        0,
      );
    } finally {
      if (prevMock !== undefined) process.env.DEV_MOCK_AI = prevMock;
    }
  });

  it("refunds the charge when no clips are produced and one section fails", async () => {
    const state = makeBaseState();
    const { fs, sync } = installFakePool(state);

    const longSentences = Array.from(
      { length: 95 },
      (_, i) => `Long transcript sentence ${i + 1} describes practical steps for consistent creative execution every week.`,
    );
    const words = makeWords(longSentences, 0, 0.4, 0.4);
    state.project.duration_sec = "600";
    fs.seedDoc(COLLECTIONS.projects, "proj-1", { ...state.project, duration_sec: 600 });
    const tKey = transcriptBlobKey("proj-1");
    fs.setBlob(tKey, { full_text: "long", words });
    fs.seedDoc(COLLECTIONS.transcripts, "proj-1", { project_id: "proj-1", words_r2_key: tKey, word_count: words.length });

    const prevMock = process.env.DEV_MOCK_AI;
    process.env.DEV_MOCK_AI = "false";
    let calls = 0;
    try {
      await assert.rejects(
        () =>
          processAnalyzeJob(
            { projectId: "proj-1" },
            {
              isFinalAttempt: true,
              callGroq: async () => {
                calls += 1;
                if (calls <= 2) {
                  throw new Error("Section 1 failed");
                }
                return JSON.stringify({ candidates: [] });
              },
            },
          ),
        /could not be processed/i,
      );
      sync();
      assert.equal(state.project.status, "failed");
      assert.equal(state.project.analysis_credits_charged, 0);
      assert.equal(state.project.analysis_charged_at, null);
      assert.equal(state.user.monthly_sec_used, 0);
      const refunds = state.ledger.filter((l) => l.reason === "analysis_refund");
      assert.equal(refunds.length, 1);
      assert.equal(refunds[0]!.amount, 10);
    } finally {
      if (prevMock !== undefined) process.env.DEV_MOCK_AI = prevMock;
    }
  });
});

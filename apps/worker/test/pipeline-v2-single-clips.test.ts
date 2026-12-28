import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type Groq from "groq-sdk";
import {
  buildSentenceUnits,
  type ClipEditData,
  type ClipSegment,
  type WordToken,
} from "@clipstack/shared";
import { COLLECTIONS } from "@clipstack/shared/firestore";
import { transcriptBlobKey } from "@clipstack/shared/storage";
import { installInMemoryFirestore } from "./mock-firestore.js";
import { extractJsonObject, processAnalyzeJob } from "../src/processors/analyze.js";
import { runClippingPipelineV2 } from "../src/processors/pipeline-v2.js";

function makeDiarizedWords(
  lines: Array<{ speaker: string; text: string }>,
  startSec = 0,
  wordDur = 0.45,
  gap = 0.8,
): WordToken[] {
  const words: WordToken[] = [];
  let t = startSec;
  for (const line of lines) {
    for (const raw of line.text.split(/\s+/)) {
      words.push({
        w: raw,
        s: Number(t.toFixed(3)),
        e: Number((t + wordDur).toFixed(3)),
        startMs: Math.round(t * 1000),
        endMs: Math.round((t + wordDur) * 1000),
        speakerId: line.speaker,
        granularity: "word",
      });
      t += wordDur + 0.05;
    }
    t += gap;
  }
  return words;
}

interface StoredClip {
  id: string;
  project_id: string;
  title: string;
  hook_reason: string;
  status: string;
  start_sec: number;
  end_sec: number;
  segments: ClipSegment[];
  edit_data: ClipEditData;
}

interface FakeState {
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
    duration_sec: string;
    status: string;
    error_message: string | null;
    progress_label: string | null;
    analysis_credits_charged: number;
    analysis_charged_at: string | null;
  };
  words: WordToken[];
  ledger: Array<{
    user_id: string;
    team_id: string | null;
    project_id: string | null;
    amount: number;
    reason: string;
    period_key: string;
    created_at: Date;
  }>;
  clips: StoredClip[];
  writtenAssetsCount: number;
  txChain: Promise<void>;
}

function installFakePool(state: FakeState) {
  const fs = installInMemoryFirestore();
  fs.seedDoc(COLLECTIONS.users, state.user.id, { ...state.user });
  fs.seedDoc(COLLECTIONS.projects, state.project.id, {
    ...state.project,
    duration_sec: Number(state.project.duration_sec),
    clip_count: state.clips.length,
  });
  const tKey = transcriptBlobKey(state.project.id);
  fs.setBlob(tKey, {
    full_text: state.words.map((w) => w.w).join(" "),
    words: state.words,
  });
  fs.seedDoc(COLLECTIONS.transcripts, state.project.id, {
    project_id: state.project.id,
    language: "en",
    timing_granularity: "word",
    words_r2_key: tKey,
    word_count: state.words.length,
  });
  for (const c of state.clips) {
    fs.seedDoc(COLLECTIONS.clips, c.id, { ...c });
  }
  return () => {
    const p = fs.getDoc(COLLECTIONS.projects, state.project.id);
    if (p) {
      Object.assign(state.project, {
        ...p,
        duration_sec: String(p.duration_sec ?? state.project.duration_sec),
      });
    }
    const u = fs.getDoc(COLLECTIONS.users, state.user.id);
    if (u) Object.assign(state.user, u);
    state.clips = fs.listDocs(COLLECTIONS.clips) as unknown as StoredClip[];
    state.ledger = fs.listDocs(COLLECTIONS.creditLedger) as unknown as FakeState["ledger"];
  };
}

function makeState(
  words: WordToken[],
  overrides?: Partial<FakeState["project"]>,
): FakeState {
  const dur = Math.ceil(words[words.length - 1]!.e + 2);
  return {
    user: {
      id: "user-v2",
      email: "editor@example.com",
      plan_tier: "pro",
      extra_seats: 0,
      monthly_sec_used: 0,
    },
    project: {
      id: "proj-v2",
      user_id: "user-v2",
      team_id: null,
      title: "Pipeline v2 Single Clips",
      lens: "actionable_tip",
      custom_prompt: null,
      duration_sec: String(dur),
      status: "analyzing",
      error_message: null,
      progress_label: null,
      analysis_credits_charged: 0,
      analysis_charged_at: null,
      ...overrides,
    },
    words,
    ledger: [],
    clips: [],
    writtenAssetsCount: 2,
    txChain: Promise.resolve(),
  };
}

describe("Clipping Pipeline v2 Single Clips (analyze.ts)", () => {
  it("labels sentences as [S####][Speaker] and resolves clip bounds strictly from word timestamps", async () => {
    const words = makeDiarizedWords([
      { speaker: "A", text: "Here is the context setup before the main takeaway." },
      { speaker: "A", text: "Stop chasing ten goals at once and pick one concrete priority every morning." },
      { speaker: "B", text: "That single change doubled my output within thirty days without working longer hours." },
      { speaker: "A", text: "Review your weekly results every Friday and drop whatever did not move the needle." },
      { speaker: "B", text: "Consistency beats intensity whenever you build something meant to last for years." },
    ]);
    const sentences = buildSentenceUnits(words);
    const state = makeState(words);
    const sync = installFakePool(state);

    let extractPrompt = "";
    const prevMock = process.env.DEV_MOCK_AI;
    process.env.DEV_MOCK_AI = "false";
    try {
      await processAnalyzeJob(
        { projectId: "proj-v2" },
        {
          isFinalAttempt: true,
          callGroq: async (_groq, params) => {
            if (params.systemPrompt.includes("strict second editor")) {
              return JSON.stringify({
                results: [
                  {
                    candidate_id: "C1",
                    verdict: "keep",
                    start_id: "",
                    end_id: "",
                    hook: 5,
                    standalone: 4,
                    payoff: 5,
                    relevance: 5,
                    best_platform: "instagram_reels",
                    reason: "Saveable daily focus takeaway with clear payoff.",
                  },
                ],
              });
            }
            extractPrompt = params.userPrompt;
            return JSON.stringify({
              candidates: [
                {
                  start_id: "S0002",
                  end_id: "S0005",
                  topic_ids: [],
                  title: "Pick One Priority Every Morning",
                  why: "Strong hook and clear payoff.",
                  opening_quote: "Stop chasing ten goals",
                },
              ],
            });
          },
        },
      );
    } finally {
      if (prevMock !== undefined) process.env.DEV_MOCK_AI = prevMock;
    }

    // Prompt carries sentence IDs + speaker labels wrapped inside <transcript>
    assert.match(extractPrompt, /<transcript>[\s\S]*\[S0001\]\[A\]/);
    assert.match(extractPrompt, /\[S0003\]\[B\]/);
    sync();
    assert.equal(state.project.status, "ready");
    assert.equal(state.clips.length, 1);

    const saved = state.clips[0]!;
    const s2 = sentences[1]!;
    const s5 = sentences[4]!;
    // Resolved strictly from code-side word indices + small padding
    assert.equal(saved.segments[0]!.start_word_idx, s2.startWordIdx);
    assert.equal(saved.segments[0]!.end_word_idx, s5.endWordIdx);
    assert.ok(saved.start_sec <= s2.startSec && saved.start_sec >= sentences[0]!.endSec);
    assert.ok(saved.end_sec >= s5.endSec);
    // Judge platform choice and reason preserved verbatim
    assert.equal(saved.edit_data.platform_fit?.best_platform, "instagram_reels");
    assert.equal(
      saved.edit_data.platform_fit?.reason,
      "Saveable daily focus takeaway with clear payoff.",
    );
    // Editorial score normalized from 5+4+5+5 = 19/20 -> 95
    assert.equal(saved.edit_data.score?.value, 95);
  });

  it("retries extract once when all returned candidates fail validation, and does NOT retry empty []", async () => {
    const words = makeDiarizedWords(
      Array.from({ length: 10 }, (_, i) => ({
        speaker: "A",
        text: `Sentence ${i + 1} delivers a concrete lesson for creators building consistent habits.`,
      })),
    );

    // Case 1: invalid candidates on attempt 1 -> retried once -> succeeds
    let extractCalls = 0;
    const retryPrompts: string[] = [];
    const retried = await runClippingPipelineV2({
      groq: {} as Groq,
      model: "mock",
      projectId: "p-retry-invalid",
      projectTitle: "Retry Invalid",
      lens: "actionable_tip",
      customPrompt: null,
      words,
      durationSec: Math.ceil(words[words.length - 1]!.e + 2),
      skipRemixStage: true,
      maxRemixes: 0,
      callGroq: async (_groq, params) => {
        if (params.systemPrompt.includes("strict second editor")) {
          return JSON.stringify({
            results: [
              {
                candidate_id: "C1",
                verdict: "keep",
                hook: 4,
                standalone: 4,
                payoff: 4,
                relevance: 4,
                best_platform: "tiktok",
                reason: "Solid.",
              },
            ],
          });
        }
        extractCalls += 1;
        retryPrompts.push(params.userPrompt);
        if (extractCalls === 1) {
          return JSON.stringify({
            candidates: [
              { start_id: "S9999", end_id: "S9999", topic_ids: [], title: "Bad ID", why: "" },
              { start_id: "S0005", end_id: "S0002", topic_ids: [], title: "Reversed", why: "" },
              { start_id: "S0001", end_id: "S0001", topic_ids: [], title: "Too short", why: "" },
            ],
          });
        }
        return JSON.stringify({
          candidates: [
            { start_id: "S0001", end_id: "S0005", topic_ids: [], title: "Valid Retry Clip", why: "Fixed" },
          ],
        });
      },
      extractJson: extractJsonObject,
    });

    assert.equal(extractCalls, 2);
    assert.match(retryPrompts[1]!, /exact \[S####\] IDs/);
    assert.equal(retried.selectedClips.length, 1);
    assert.equal(retried.selectedClips[0]!.title, "Valid Retry Clip");
    assert.equal(retried.chunkRecords[0]!.status, "completed");
    assert.equal(retried.partial, false);

    // Case 2: empty array [] on attempt 1 -> NO retry
    let emptyCalls = 0;
    const emptyRes = await runClippingPipelineV2({
      groq: {} as Groq,
      model: "mock",
      projectId: "p-empty-no-retry",
      projectTitle: "Empty No Retry",
      lens: "actionable_tip",
      customPrompt: null,
      words,
      durationSec: Math.ceil(words[words.length - 1]!.e + 2),
      skipRemixStage: true,
      maxRemixes: 0,
      callGroq: async () => {
        emptyCalls += 1;
        return JSON.stringify({ candidates: [] });
      },
      extractJson: extractJsonObject,
    });

    assert.equal(emptyCalls, 1);
    assert.equal(emptyRes.selectedClips.length, 0);
    assert.equal(emptyRes.partial, false);
  });

  it("handles Judge keep, fix (valid & out-of-scope), and reject (with 0 scores and null IDs)", async () => {
    const words = makeDiarizedWords(
      Array.from({ length: 24 }, (_, i) => ({
        speaker: i % 2 === 0 ? "A" : "B",
        text: `Line ${i + 1} explains an actionable strategy for shipping creative work consistently every week.`,
      })),
    );
    const sentences = buildSentenceUnits(words);
    const state = makeState(words);
    const sync = installFakePool(state);

    const prevMock = process.env.DEV_MOCK_AI;
    process.env.DEV_MOCK_AI = "false";
    try {
      await processAnalyzeJob(
        { projectId: "proj-v2" },
        {
          isFinalAttempt: true,
          callGroq: async (_groq, params) => {
            if (params.systemPrompt.includes("Repair this clip's sentence boundaries")) {
              if (params.userPrompt.includes("S0002")) {
                // Valid repair pulling back to S0001
                return JSON.stringify({
                  start_id: "S0001",
                  end_id: "S0005",
                  reason: "Added setup line S0001.",
                });
              }
              if (params.userPrompt.includes("S0009")) {
                // Out-of-scope repair ID S0024 -> must be ignored, keeping S0009..S0013
                return JSON.stringify({
                  start_id: "S0009",
                  end_id: "S0024",
                  reason: "Out of scope attempt.",
                });
              }
              return JSON.stringify({
                start_id: "S0018",
                end_id: "S0022",
                reason: "Unfixable.",
              });
            }
            if (params.systemPrompt.includes("strict second editor")) {
              const isRejudge = !params.userPrompt.includes("\n\n--- ");
              const ids = [...params.userPrompt.matchAll(/^--- (C\d+)\b/gm)].map((m) => m[1]!);
              return JSON.stringify({
                results: ids.map((id) => {
                  if (id === "C1") {
                    return {
                      candidate_id: "C1",
                      verdict: isRejudge ? "keep" : "fix",
                      hook: 4,
                      standalone: 5,
                      payoff: 4,
                      relevance: 5,
                      best_platform: "youtube_shorts",
                      reason: isRejudge ? "Opening now clear." : "Needs setup line.",
                    };
                  }
                  if (id === "C2") {
                    return {
                      candidate_id: "C2",
                      verdict: isRejudge ? "keep" : "FIX",
                      hook: 3,
                      standalone: 4,
                      payoff: 3,
                      relevance: 4,
                      best_platform: "tiktok",
                      reason: "Keep original range.",
                    };
                  }
                  // Still fails on re-judge ("fix" or "reject") -> MUST be dropped
                  return {
                    candidate_id: "C3",
                    verdict: "reject",
                    hook: 0,
                    standalone: 0,
                    payoff: 0,
                    relevance: 0,
                    best_platform: null,
                    reason: "Incomplete thought.",
                  };
                }),
              });
            }
            if (params.systemPrompt.includes("Build highlight remixes")) {
              return JSON.stringify({ remixes: [] });
            }
            return JSON.stringify({
              candidates: [
                { start_id: "S0002", end_id: "S0005", topic_ids: [], title: "Fixed Clip", why: "needs S0001" },
                { start_id: "S0009", end_id: "S0013", topic_ids: [], title: "Safe Scope Clip", why: "ok" },
                { start_id: "S0018", end_id: "S0022", topic_ids: [], title: "Rejected Clip", why: "weak" },
              ],
            });
          },
        },
      );
    } finally {
      if (prevMock !== undefined) process.env.DEV_MOCK_AI = prevMock;
    }

    sync();
    assert.equal(state.clips.length, 2);
    const fixed = state.clips.find((c) => c.title === "Fixed Clip")!;
    const safeScope = state.clips.find((c) => c.title === "Safe Scope Clip")!;
    const rejected = state.clips.find((c) => c.title === "Rejected Clip");

    assert.equal(rejected, undefined, "Rejected clip with 0 scores and null IDs must be dropped");
    // C1 expanded to include S0001
    assert.equal(fixed.segments[0]!.start_word_idx, sentences[0]!.startWordIdx);
    assert.equal(fixed.segments[0]!.end_word_idx, sentences[4]!.endWordIdx);
    // C2 ignored out-of-scope S0024 and kept original S0009..S0013
    assert.equal(safeScope.segments[0]!.start_word_idx, sentences[8]!.startWordIdx);
    assert.equal(safeScope.segments[0]!.end_word_idx, sentences[12]!.endWordIdx);
  });

  it("saves clips from healthy chunks when one chunk fails and marks readyLabel partial (never no clips found)", async () => {
    const words = makeDiarizedWords(
      Array.from({ length: 110 }, (_, i) => ({
        speaker: "A",
        text: `Long video sentence number ${i + 1} explains detailed creator workflow systems and disciplined execution habits.`,
      })),
      0,
      0.4,
      0.4,
    );
    const state = makeState(words);
    const sync = installFakePool(state);

    let failedOnce = false;
    const prevMock = process.env.DEV_MOCK_AI;
    process.env.DEV_MOCK_AI = "false";
    try {
      await processAnalyzeJob(
        { projectId: "proj-v2" },
        {
          isFinalAttempt: true,
          callGroq: async (_groq, params) => {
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
                  best_platform: "youtube_shorts",
                  reason: "Strong surviving clip.",
                })),
              });
            }
            if (params.systemPrompt.includes("Build highlight remixes")) {
              return JSON.stringify({ remixes: [] });
            }
            // Fail the entire first section (including both split halves)
            if (params.userPrompt.includes("Section 1 of")) {
              failedOnce = true;
              throw new Error("Transient 503 on section 1");
            }
            // Return a valid clip from section 2
            const firstMatch = params.userPrompt.match(/\[(S\d{4})\]/);
            if (firstMatch) {
              const num = Number.parseInt(firstMatch[1]!.slice(1), 10);
              const startId = `S${String(num).padStart(4, "0")}`;
              const endId = `S${String(num + 4).padStart(4, "0")}`;
              return JSON.stringify({
                candidates: [
                  { start_id: startId, end_id: endId, topic_ids: [], title: "Surviving Section Clip", why: "clear" },
                ],
              });
            }
            return JSON.stringify({ candidates: [] });
          },
        },
      );
    } finally {
      if (prevMock !== undefined) process.env.DEV_MOCK_AI = prevMock;
    }

    assert.equal(failedOnce, true);
    sync();
    assert.equal(state.project.status, "ready");
    assert.match(state.project.progress_label ?? "", /^Partial/);
    assert.doesNotMatch(state.project.progress_label ?? "", /0 section/);
    assert.ok(state.clips.some((c) => c.title === "Surviving Section Clip"));
  });

  it("prioritizes topic coverage, preserves completed clips & written_assets, and replaces drafts transactionally", async () => {
    const words = makeDiarizedWords(
      Array.from({ length: 30 }, (_, i) => ({
        speaker: "A",
        text: `Topic segment sentence ${i + 1} shares practical advice for founders and creators every day.`,
      })),
    );
    const state = makeState(words, {
      lens: "custom_prompt",
      custom_prompt: "1. Dangote lesson\n2. Overprotecting a child\n3. Missing topic",
    });
    state.clips.push(
      {
        id: "old-draft",
        project_id: "proj-v2",
        title: "Old Draft",
        hook_reason: "old",
        status: "draft",
        start_sec: 1,
        end_sec: 10,
        segments: [{ start_sec: 1, end_sec: 10 }],
        edit_data: {} as ClipEditData,
      },
      {
        id: "exported-clip",
        project_id: "proj-v2",
        title: "Already Exported",
        hook_reason: "keep",
        status: "completed",
        start_sec: 15,
        end_sec: 30,
        segments: [{ start_sec: 15, end_sec: 30 }],
        edit_data: {} as ClipEditData,
      },
    );
    const sync = installFakePool(state);

    const prevMock = process.env.DEV_MOCK_AI;
    process.env.DEV_MOCK_AI = "false";
    try {
      await processAnalyzeJob(
        { projectId: "proj-v2" },
        {
          isFinalAttempt: true,
          callGroq: async (_groq, params) => {
            if (params.systemPrompt.includes("Extract the distinct requested clip topics")) {
              return JSON.stringify({
                topics: [
                  { id: "T1", label: "Dangote lesson", variants: ["Dangoty"] },
                  { id: "T2", label: "Overprotecting a child", variants: [] },
                  { id: "T3", label: "Missing topic", variants: [] },
                ],
              });
            }
            if (params.systemPrompt.includes("strict second editor")) {
              return JSON.stringify({
                results: [
                  {
                    candidate_id: "C1",
                    verdict: "keep",
                    hook: 4,
                    standalone: 4,
                    payoff: 4,
                    relevance: 5,
                    best_platform: "youtube_shorts",
                    reason: "Direct T1 hit.",
                  },
                  {
                    candidate_id: "C2",
                    verdict: "keep",
                    hook: 4,
                    standalone: 4,
                    payoff: 4,
                    relevance: 5,
                    best_platform: "instagram_reels",
                    reason: "Direct T2 hit.",
                  },
                ],
              });
            }
            if (params.systemPrompt.includes("Build highlight remixes")) {
              return JSON.stringify({ remixes: [] });
            }
            return JSON.stringify({
              candidates: [
                { start_id: "S0001", end_id: "S0005", topic_ids: ["T1"], title: "Dangote Takeaway", why: "T1" },
                { start_id: "S0012", end_id: "S0016", topic_ids: ["T2"], title: "Parenting Risk", why: "T2" },
              ],
            });
          },
        },
      );
    } finally {
      if (prevMock !== undefined) process.env.DEV_MOCK_AI = prevMock;
    }

    // Old draft removed, completed clip preserved, 2 new drafts added, written_assets intact
    sync();
    assert.ok(!state.clips.some((c) => c.id === "old-draft"));
    assert.ok(state.clips.some((c) => c.id === "exported-clip" && c.status === "completed"));
    assert.ok(state.clips.some((c) => c.title === "Dangote Takeaway"));
    assert.ok(state.clips.some((c) => c.title === "Parenting Risk"));
    assert.equal(state.writtenAssetsCount, 2);
    // Credits charged exactly once
    assert.equal(state.ledger.length, 1);
    assert.ok(state.project.analysis_credits_charged > 0);
    // Ready label reports exact topic coverage (2/3 topics found)
    assert.equal(state.project.progress_label, "2/3 topics found");
  });
});

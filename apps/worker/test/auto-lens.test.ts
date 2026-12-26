import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type Groq from "groq-sdk";
import type { ClipCategory, ClipEditData, ClipSegment, WordToken } from "@clipstack/shared";
import { pool } from "../src/db.js";
import { extractJsonObject, processAnalyzeJob } from "../src/processors/analyze.js";
import { runClippingPipelineV2 } from "../src/processors/pipeline-v2.js";

function makeDiarizedWords(
  lines: Array<{ speaker: string; text: string }>,
  startSec = 0,
  wordDur = 0.45,
  gap = 0.7,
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
  category: ClipCategory | null;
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
  txChain: Promise<void>;
}

function installFakePool(state: FakeState) {
  const execQuery = async (
    sql: string,
    params: unknown[] = [],
  ): Promise<{ rows: unknown[]; rowCount: number }> => {
    const norm = sql.replace(/\s+/g, " ").trim();

    if (
      norm === "BEGIN" ||
      norm === "COMMIT" ||
      norm === "ROLLBACK" ||
      norm.startsWith("DO $$") ||
      norm.startsWith("ALTER TABLE") ||
      norm.startsWith("CREATE TABLE") ||
      norm.startsWith("CREATE INDEX")
    ) {
      return { rows: [], rowCount: 0 };
    }

    if (norm.includes("pg_advisory_xact_lock")) {
      return { rows: [{ pg_advisory_xact_lock: "" }], rowCount: 1 };
    }

    if (
      norm.includes("FROM projects") &&
      (norm.includes("WHERE id = $1") || norm.includes("WHERE p.id = $1"))
    ) {
      return {
        rows: [
          {
            ...state.project,
            project_id: state.project.id,
            billing_plan_tier: state.user.plan_tier,
            billing_extra_seats: state.user.extra_seats,
            billing_owner_email: state.user.email,
            member_monthly_cap: null,
          },
        ],
        rowCount: 1,
      };
    }

    if (norm.includes("FROM users p_owner")) {
      return {
        rows: [
          {
            billing_plan_tier: state.user.plan_tier,
            billing_extra_seats: state.user.extra_seats,
            billing_owner_email: state.user.email,
            member_monthly_cap: null,
          },
        ],
        rowCount: 1,
      };
    }

    if (norm.includes("FROM transcripts WHERE project_id = $1")) {
      return {
        rows: [{ full_text: state.words.map((w) => w.w).join(" "), words: state.words }],
        rowCount: 1,
      };
    }

    if (norm.includes("FROM credit_ledger") && norm.includes("SUM(CASE WHEN amount < 0 OR reason = 'analysis_refund'")) {
      const periodKey = String(params[params.length - 1]);
      const sum = state.ledger
        .filter((l) => l.period_key === periodKey && l.user_id === String(params[0]))
        .reduce((acc, row) => (row.amount < 0 || row.reason === "analysis_refund" ? acc - row.amount : acc), 0);
      return { rows: [{ used: String(sum) }], rowCount: 1 };
    }

    if (norm.startsWith("INSERT INTO credit_ledger")) {
      const isRefund = norm.includes("'analysis_refund'");
      state.ledger.push({
        user_id: String(params[0]),
        team_id: params[1] ? String(params[1]) : null,
        project_id: params[2] ? String(params[2]) : null,
        amount: Number(params[3]),
        reason: isRefund ? "analysis_refund" : "project_analysis",
        period_key: String(params[4]),
        created_at: new Date(),
      });
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith("UPDATE projects SET analysis_credits_charged = $1")) {
      state.project.analysis_credits_charged = Number(params[0]);
      state.project.analysis_charged_at = new Date().toISOString();
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith("UPDATE projects SET status = 'ready'")) {
      state.project.status = "ready";
      state.project.error_message = null;
      state.project.progress_label = String(params[0] ?? "");
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith("UPDATE users SET monthly_sec_used = monthly_sec_used + $1")) {
      state.user.monthly_sec_used += Number(params[0]);
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith("DELETE FROM clips WHERE project_id = $1 AND status = 'draft'")) {
      state.clips = state.clips.filter((c) => c.status !== "draft");
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith("INSERT INTO clips")) {
      state.clips.push({
        id: `clip-${state.clips.length + 1}`,
        project_id: String(params[0]),
        title: String(params[1]),
        hook_reason: String(params[2]),
        status: "draft",
        start_sec: Number(params[3]),
        end_sec: Number(params[4]),
        segments: JSON.parse(String(params[5] ?? "[]")) as ClipSegment[],
        edit_data: JSON.parse(String(params[6] ?? "{}")) as ClipEditData,
        category: (params[7] as ClipCategory | null | undefined) ?? null,
      });
      return { rows: [], rowCount: 1 };
    }

    if (norm.includes("FROM clips WHERE project_id = $1")) {
      return {
        rows: state.clips.map((c) => ({
          id: c.id,
          start_sec: String(c.start_sec),
          end_sec: String(c.end_sec),
          segments: c.segments,
          layout_mode: "crop_9_16",
          crop_config: { xOffsetRatio: 0.5, autoTrack: true },
          caption_preset: "karaoke_lime",
          edit_data: c.edit_data,
        })),
        rowCount: state.clips.length,
      };
    }

    return { rows: [], rowCount: 0 };
  };

  (pool as unknown as { query: typeof execQuery }).query = execQuery;
  (pool as unknown as { connect: () => Promise<unknown> }).connect = async () => ({
    query: execQuery,
    release: () => undefined,
  });
}

function makeState(words: WordToken[], lens = "auto"): FakeState {
  return {
    user: {
      id: "user-auto",
      email: "creator@example.com",
      plan_tier: "pro",
      extra_seats: 0,
      monthly_sec_used: 0,
    },
    project: {
      id: "proj-auto",
      user_id: "user-auto",
      team_id: null,
      title: "Founder Podcast Episode",
      lens,
      custom_prompt: null,
      duration_sec: String(Math.ceil(words[words.length - 1]!.e + 2)),
      status: "analyzing",
      error_message: null,
      progress_label: null,
      analysis_credits_charged: 0,
      analysis_charged_at: null,
    },
    words,
    ledger: [],
    clips: [],
    txChain: Promise.resolve(),
  };
}

describe("Auto Lens (whole-video profile, single-pass extraction, variety judging)", () => {
  it("profiles the whole video first, extracts in ONE pass, judges on full text, favours variety, and saves category + reason", async () => {
    const words = makeDiarizedWords(
      Array.from({ length: 24 }, (_, i) => ({
        speaker: i % 2 === 0 ? "A" : "B",
        text: `Segment line ${i + 1} shares founder lessons on hiring, storytelling, and breaking myths with clarity.`,
      })),
    );
    const state = makeState(words, "auto");
    installFakePool(state);

    const callOrder: string[] = [];
    let extractPrompt = "";
    let extractCount = 0;

    const prevMock = process.env.DEV_MOCK_AI;
    process.env.DEV_MOCK_AI = "false";
    try {
      await processAnalyzeJob(
        { projectId: "proj-auto" },
        {
          isFinalAttempt: true,
          callGroq: async (_groq, params) => {
            if (params.systemPrompt.includes("compact whole-video profile")) {
              callOrder.push("profile");
              return JSON.stringify({
                video_type: "podcast interview",
                speakers: ["Host (A)", "Guest Founder (B)"],
                main_topics: ["hiring early engineers", "myth-busting growth"],
                summary: "A candid founder interview covering hiring and contrarian growth lessons.",
              });
            }
            if (params.systemPrompt.includes("in a single pass")) {
              callOrder.push("extract");
              extractCount += 1;
              extractPrompt = params.userPrompt;
              return JSON.stringify({
                candidates: [
                  { start_id: "S0001", end_id: "S0005", category: "advice", title: "Hire Generalists First", why: "Practical hiring advice." },
                  { start_id: "S0007", end_id: "S0011", category: "contrarian", title: "Ignore Vanity Metrics", why: "Challenges growth dogma." },
                  { start_id: "S0013", end_id: "S0017", category: "story", title: "First Failed Launch", why: "Memorable founder story." },
                  { start_id: "S0019", end_id: "S0023", category: "hook", title: "Weak Hook Rejected", why: "Needs more context." },
                ],
              });
            }
            if (params.systemPrompt.includes("strict second editor")) {
              callOrder.push("judge");
              return JSON.stringify({
                results: [
                  {
                    candidate_id: "C1",
                    verdict: "keep",
                    category: "advice",
                    hook: 4,
                    standalone: 5,
                    payoff: 4,
                    relevance: 5,
                    best_platform: "youtube_shorts",
                    reason: "Actionable early hiring checklist.",
                  },
                  {
                    candidate_id: "C2",
                    verdict: "keep",
                    category: "answer", // Judge updates category from contrarian -> answer
                    hook: 5,
                    standalone: 4,
                    payoff: 4,
                    relevance: 5,
                    best_platform: "tiktok",
                    reason: "Sharp direct answer debunking vanity metrics.",
                  },
                  {
                    candidate_id: "C3",
                    verdict: "keep",
                    category: "story",
                    hook: 4,
                    standalone: 4,
                    payoff: 5,
                    relevance: 4,
                    best_platform: "instagram_reels",
                    reason: "Complete launch failure arc.",
                  },
                  {
                    candidate_id: "C4",
                    verdict: "reject",
                    category: "hook",
                    hook: 0,
                    standalone: 0,
                    payoff: 0,
                    relevance: 0,
                    best_platform: null,
                    reason: "Too vague standalone.",
                  },
                ],
              });
            }
            if (params.systemPrompt.includes("Build highlight remixes")) {
              return JSON.stringify({ remixes: [] });
            }
            return JSON.stringify({});
          },
        },
      );
    } finally {
      if (prevMock !== undefined) process.env.DEV_MOCK_AI = prevMock;
    }

    // Profile runs FIRST, then ONE extraction pass, then Judge
    assert.deepEqual(callOrder, ["profile", "extract", "judge"]);
    assert.equal(extractCount, 1);
    assert.match(extractPrompt, /podcast interview/);
    assert.match(extractPrompt, /Guest Founder \(B\)/);
    assert.match(extractPrompt, /hiring early engineers/);

    // 3 passed, 1 rejected -> 3 saved with category & reason in both DB column and edit_data
    assert.equal(state.project.status, "ready");
    assert.equal(state.clips.length, 3);

    const byTitle = new Map(state.clips.map((c) => [c.title, c]));
    assert.equal(byTitle.get("Hire Generalists First")!.category, "advice");
    assert.equal(byTitle.get("Hire Generalists First")!.hook_reason, "Actionable early hiring checklist.");
    assert.equal(byTitle.get("Hire Generalists First")!.edit_data.category, "advice");
    assert.equal(byTitle.get("Hire Generalists First")!.edit_data.category_reason, "Actionable early hiring checklist.");

    // Judge category update persisted
    assert.equal(byTitle.get("Ignore Vanity Metrics")!.category, "answer");
    assert.equal(byTitle.get("Ignore Vanity Metrics")!.edit_data.category, "answer");
    assert.equal(byTitle.get("Ignore Vanity Metrics")!.hook_reason, "Sharp direct answer debunking vanity metrics.");

    assert.equal(byTitle.get("First Failed Launch")!.category, "story");
    assert.equal(byTitle.has("Weak Hook Rejected"), false);
  });

  it("profiles long multi-chunk transcripts in batches, merges them, and gives the merged profile to every chunk's extraction", async () => {
    const words = makeDiarizedWords(
      Array.from({ length: 120 }, (_, i) => ({
        speaker: i % 2 === 0 ? "A" : "B",
        text: `Long episode sentence ${i + 1} explores practical lessons about building resilient products and scaling teams.`,
      })),
      0,
      0.4,
      0.4,
    );

    let profileCalls = 0;
    let mergeCalls = 0;
    const extractPrompts: string[] = [];

    const res = await runClippingPipelineV2({
      groq: {} as Groq,
      model: "mock",
      projectId: "p-auto-long",
      projectTitle: "Long Auto Episode",
      lens: "auto",
      customPrompt: null,
      words,
      durationSec: Math.ceil(words[words.length - 1]!.e + 2),
      skipRemixStage: true,
      maxRemixes: 0,
      callGroq: async (_groq, params) => {
        if (params.systemPrompt.includes("compact whole-video profile")) {
          profileCalls += 1;
          return JSON.stringify({
            video_type: "podcast interview",
            speakers: profileCalls === 1 ? ["Host (A)"] : ["Guest (B)"],
            main_topics: profileCalls === 1 ? ["early hiring"] : ["late-stage scaling"],
            summary: `Summary part ${profileCalls}.`,
          });
        }
        if (params.systemPrompt.includes("Merge these partial transcript section profiles")) {
          mergeCalls += 1;
          return JSON.stringify({
            video_type: "podcast interview",
            speakers: ["Host (A)", "Guest (B)"],
            main_topics: ["early hiring", "late-stage scaling"],
            summary: "Full arc from early hiring through late-stage scaling.",
          });
        }
        if (params.systemPrompt.includes("in a single pass")) {
          extractPrompts.push(params.userPrompt);
          return JSON.stringify({ candidates: [] });
        }
        return JSON.stringify({});
      },
      extractJson: extractJsonObject,
    });

    assert.ok(profileCalls >= 2, `Expected batched profiling (>=2 calls), got ${profileCalls}`);
    assert.ok(mergeCalls >= 1, "Expected partial profiles to be merged");
    assert.equal(extractPrompts.length, profileCalls, "Expected one extraction pass per chunk");
    // EVERY extraction call (including chunk 1) receives the merged profile mentioning the END topic
    for (const p of extractPrompts) {
      assert.match(p, /late-stage scaling/);
      assert.match(p, /early hiring/);
      assert.match(p, /Guest \(B\)/);
    }
    assert.equal(res.videoProfile?.videoType, "podcast interview");
    assert.deepEqual(res.videoProfile?.mainTopics, ["early hiring", "late-stage scaling"]);
  });

  it("enforces no minimum count when every auto-lens candidate is rejected by Judge (keeps billing intact)", async () => {
    const words = makeDiarizedWords(
      Array.from({ length: 12 }, (_, i) => ({
        speaker: "A",
        text: `Casual intro line ${i + 1} with nothing self-contained worth clipping.`,
      })),
    );
    const state = makeState(words, "auto");
    installFakePool(state);

    const prevMock = process.env.DEV_MOCK_AI;
    process.env.DEV_MOCK_AI = "false";
    try {
      await processAnalyzeJob(
        { projectId: "proj-auto" },
        {
          isFinalAttempt: true,
          callGroq: async (_groq, params) => {
            if (params.systemPrompt.includes("compact whole-video profile")) {
              return JSON.stringify({
                video_type: "vlog",
                speakers: ["Creator (A)"],
                main_topics: ["casual intro"],
                summary: "Short casual intro.",
              });
            }
            if (params.systemPrompt.includes("in a single pass")) {
              return JSON.stringify({
                candidates: [
                  { start_id: "S0001", end_id: "S0006", category: "hook", title: "Weak", why: "meh" },
                ],
              });
            }
            if (params.systemPrompt.includes("strict second editor")) {
              return JSON.stringify({
                results: [
                  {
                    candidate_id: "C1",
                    verdict: "reject",
                    category: "hook",
                    hook: 1,
                    standalone: 1,
                    payoff: 1,
                    relevance: 1,
                    best_platform: null,
                    reason: "No standalone value.",
                  },
                ],
              });
            }
            return JSON.stringify({});
          },
        },
      );
    } finally {
      if (prevMock !== undefined) process.env.DEV_MOCK_AI = prevMock;
    }

    assert.equal(state.project.status, "ready");
    assert.equal(state.project.progress_label, "no clips found");
    assert.equal(state.clips.length, 0);
    // All sections succeeded -> charge kept (no refund)
    assert.ok(state.project.analysis_credits_charged > 0);
    assert.equal(state.ledger.filter((l) => l.reason === "analysis_refund").length, 0);
  });

  it("leaves existing lenses (actionable_tip) completely unchanged with no video profiling call", async () => {
    const words = makeDiarizedWords(
      Array.from({ length: 12 }, (_, i) => ({
        speaker: "A",
        text: `Advice sentence ${i + 1} gives practical guidance for daily creator progress.`,
      })),
    );
    let profileCalls = 0;
    let sawCreatorLensPrompt = false;

    const res = await runClippingPipelineV2({
      groq: {} as Groq,
      model: "mock",
      projectId: "p-legacy-lens",
      projectTitle: "Legacy Lens Test",
      lens: "actionable_tip",
      customPrompt: null,
      words,
      durationSec: Math.ceil(words[words.length - 1]!.e + 2),
      skipRemixStage: true,
      maxRemixes: 0,
      callGroq: async (_groq, params) => {
        if (params.systemPrompt.includes("compact whole-video profile")) {
          profileCalls += 1;
        }
        if (params.userPrompt.includes("Creator lens:")) {
          sawCreatorLensPrompt = true;
        }
        return JSON.stringify({ candidates: [] });
      },
      extractJson: extractJsonObject,
    });

    assert.equal(profileCalls, 0);
    assert.equal(sawCreatorLensPrompt, true);
    assert.equal(res.videoProfile, null);
  });
});

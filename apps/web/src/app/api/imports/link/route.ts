import { NextResponse } from "next/server";
import {
  classifyAndNormalizeImportUrl,
  getImportConfig,
  hasPlanFeature,
  linkImportSchema,
  resolveAndValidateHost,
  RIGHTS_CONFIRMATION_TEXT,
} from "@clipstack/shared";
import { newId, nowIso } from "@clipstack/shared/firestore";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import { addMediaFastJob } from "@/lib/redis";
import {
  getUserPlanAndCreditSummary,
  requireProjectRole,
  TeamAccessRemovedError,
} from "@/lib/workspace";

export async function POST(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;
    const user = auth.user;

    const body = (await request.json()) as unknown;
    const parsed = linkImportSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error:
            parsed.error.issues[0]?.message ||
            "Invalid link import request",
          details: parsed.error.flatten(),
        },
        { status: 400 },
      );
    }

    const {
      url,
      title,
      lens,
      customPrompt,
      teamId,
      rightsTextVersion,
    } = parsed.data;

    let summary;
    try {
      summary = await getUserPlanAndCreditSummary(user.id, teamId ?? null);
    } catch (err) {
      if (err instanceof TeamAccessRemovedError) {
        return NextResponse.json(
          {
            error: err.message,
            code: "TEAM_ACCESS_REMOVED",
            teamId: err.teamId,
            teamName: err.teamName,
          },
          { status: 403 },
        );
      }
      throw err;
    }

    if (!hasPlanFeature(summary.planTier, "link_import")) {
      return NextResponse.json(
        {
          error:
            "Paste-link import requires a Starter or Pro plan. Upload a video file directly or upgrade to unlock link imports.",
          code: "PLAN_UPGRADE_REQUIRED",
        },
        { status: 403 },
      );
    }

    if (teamId) {
      const roleErr = requireProjectRole(summary.memberRole, [
        "owner",
        "editor",
      ]);
      if (roleErr) return roleErr;
    }

    if (summary.remainingCredits < 1) {
      return NextResponse.json(
        {
          error: `Insufficient credits on ${summary.planConfig.label} plan (${summary.usedCreditsThisMonth}/${summary.monthlyCreditsTotal} credits used this month).`,
        },
        { status: 403 },
      );
    }
    if (
      summary.team &&
      summary.memberMonthlyCap !== null &&
      summary.memberUsedThisMonth >= summary.memberMonthlyCap
    ) {
      return NextResponse.json(
        {
          error: `Your monthly limit has been reached. Your limit: ${summary.memberMonthlyCap}. Used: ${summary.memberUsedThisMonth}. You can use: ${summary.memberAvailableCredits}.`,
        },
        { status: 403 },
      );
    }

    const classified = classifyAndNormalizeImportUrl(url);
    if (!classified.ok) {
      return NextResponse.json(
        {
          error: classified.reason,
          code: classified.code,
          showYoutubeHelp:
            classified.code === "BLOCKED_SOURCE" || classified.isYouTube,
        },
        { status: 400 },
      );
    }

    const cfg = getImportConfig();
    const dayAgoIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const hourAgoMs = Date.now() - 60 * 60 * 1000;
    const rateSnap = await db
      .collection(COLLECTIONS.rightsConfirmations)
      .where("user_id", "==", user.id)
      .where("source_type", "==", "link")
      .where("created_at", ">=", dayAgoIso)
      .get();

    const lastDay = rateSnap.size;
    let lastHour = 0;
    for (const doc of rateSnap.docs) {
      const createdMs = Date.parse(String(doc.data().created_at ?? "")) || 0;
      if (createdMs >= hourAgoMs) lastHour += 1;
    }

    if (lastHour >= cfg.rateLimitPerHour) {
      return NextResponse.json(
        {
          error: `Hourly link import limit reached (${cfg.rateLimitPerHour}/hour). Try again later or upload your video file directly.`,
          code: "RATE_LIMIT_EXCEEDED",
        },
        { status: 429 },
      );
    }
    if (lastDay >= cfg.rateLimitPerDay) {
      return NextResponse.json(
        {
          error: `Daily link import limit reached (${cfg.rateLimitPerDay}/day). Try again tomorrow or upload your video file directly.`,
          code: "RATE_LIMIT_EXCEEDED",
        },
        { status: 429 },
      );
    }

    try {
      await resolveAndValidateHost(classified.hostname);
    } catch {
      return NextResponse.json(
        {
          error:
            "That link resolves to a restricted, private, or unreachable network address and cannot be imported.",
          code: "UNSAFE_URL",
        },
        { status: 400 },
      );
    }

    const initialTitle = title?.trim() || "Link Video Import";
    const projectId = newId();
    const confirmId = newId();
    const ts = nowIso();

    const batch = db.batch();
    batch.set(db.collection(COLLECTIONS.projects).doc(projectId), {
      id: projectId,
      user_id: user.id,
      team_id: summary.team?.id ?? null,
      title: initialTitle,
      source_type: "link",
      source_url: classified.displayUrl,
      lens,
      custom_prompt: customPrompt ?? null,
      status: "ingesting",
      source_r2_key: "",
      proxy_r2_key: null,
      audio_r2_key: null,
      face_track_r2_key: null,
      edit_timeline_r2_key: null,
      duration_sec: null,
      fps: 30,
      width: null,
      height: null,
      error_message: null,
      analysis_credits_charged: 0,
      analysis_charged_at: null,
      media_purged_at: null,
      progress_percent: null,
      progress_label: null,
      pipeline_run_id: null,
      stage_started_at: null,
      clip_count: 0,
      updated_at: ts,
      created_at: ts,
    });
    batch.set(db.collection(COLLECTIONS.rightsConfirmations).doc(confirmId), {
      id: confirmId,
      user_id: user.id,
      project_id: projectId,
      source_type: "link",
      source_url: classified.displayUrl,
      checkbox_text_version: rightsTextVersion,
      checkbox_text: RIGHTS_CONFIRMATION_TEXT,
      created_at: ts,
    });
    await batch.commit();

    try {
      await addMediaFastJob("link_import", {
        projectId,
        fetchUrl: classified.fetchUrl,
        displayUrl: classified.displayUrl,
        sourceKind: classified.sourceKind,
        maxFileSizeBytes: summary.planConfig.maxImportFileSizeBytes,
      });
    } catch (queueErr) {
      await db
        .collection(COLLECTIONS.projects)
        .doc(projectId)
        .update({
          status: "failed",
          error_message: (queueErr instanceof Error
            ? queueErr.message
            : "Could not queue import"
          ).slice(0, 1000),
          updated_at: nowIso(),
        })
        .catch(() => {});
      throw queueErr;
    }

    return NextResponse.json(
      { projectId, status: "ingesting" },
      { status: 202 },
    );
  } catch (err) {
    console.error("[POST /api/imports/link]", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Failed to queue link import",
      },
      { status: 500 },
    );
  }
}

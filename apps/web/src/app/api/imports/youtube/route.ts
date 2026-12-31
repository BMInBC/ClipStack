import { NextResponse } from "next/server";
import {
  isLegacyYoutubeImportEnabled,
  youtubeImportSchema,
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
    if (!isLegacyYoutubeImportEnabled()) {
      return NextResponse.json(
        {
          error:
            "YouTube link import is disabled. Download your own video from YouTube Studio or Google Takeout and upload it directly.",
          code: "LEGACY_YOUTUBE_IMPORT_DISABLED",
          showYoutubeHelp: true,
        },
        { status: 403 },
      );
    }

    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;
    const user = auth.user;

    const body = (await request.json()) as unknown;
    const parsed = youtubeImportSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        {
          error:
            parsed.error.issues[0]?.message ||
            "Invalid YouTube import request",
          details: parsed.error.flatten(),
        },
        { status: 400 },
      );
    }

    const { url, title, lens, customPrompt, teamId } = parsed.data;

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

    const initialTitle = title?.trim() || "YouTube Video Import";
    const projectId = newId();
    const ts = nowIso();
    await db.collection(COLLECTIONS.projects).doc(projectId).set({
      id: projectId,
      user_id: user.id,
      team_id: summary.team?.id ?? null,
      title: initialTitle,
      source_type: "legacy_youtube",
      source_url: url,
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

    try {
      await addMediaFastJob("youtube_import", { projectId, url });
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
    console.error("[POST /api/imports/youtube]", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Failed to queue YouTube import",
      },
      { status: 500 },
    );
  }
}

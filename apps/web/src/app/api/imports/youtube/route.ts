import { NextResponse } from "next/server";
import {
  isLegacyYoutubeImportEnabled,
  youtubeImportSchema,
} from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import { addMediaFastJob } from "@/lib/redis";
import {
  getUserPlanAndCreditSummary,
  requireProjectRole,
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

    const summary = await getUserPlanAndCreditSummary(
      user.id,
      teamId ?? null,
    );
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
      summary.memberMonthlyCap !== null &&
      summary.memberUsedThisMonth >= summary.memberMonthlyCap
    ) {
      return NextResponse.json(
        {
          error: `Your per-member monthly credit cap (${summary.memberMonthlyCap} credits) has been reached.`,
        },
        { status: 403 },
      );
    }

    const initialTitle = title?.trim() || "YouTube Video Import";
    const projectRes = await pool.query<{ id: string }>(
      `INSERT INTO projects (user_id, team_id, title, lens, custom_prompt, status, source_r2_key)
       VALUES ($1, $2, $3, $4, $5, 'ingesting', '')
       RETURNING id`,
      [user.id, summary.team?.id ?? null, initialTitle, lens, customPrompt ?? null],
    );

    const projectId = projectRes.rows[0]!.id;

    try {
      await addMediaFastJob("youtube_import", { projectId, url });
    } catch (queueErr) {
      await pool
        .query(
          `UPDATE projects
           SET status = 'failed', error_message = $1, updated_at = NOW()
           WHERE id = $2`,
          [
            (queueErr instanceof Error
              ? queueErr.message
              : "Could not queue import"
            ).slice(0, 1000),
            projectId,
          ],
        )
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

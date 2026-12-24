import { NextResponse } from "next/server";
import {
  classifyAndNormalizeImportUrl,
  getImportConfig,
  hasPlanFeature,
  linkImportSchema,
  resolveAndValidateHost,
  RIGHTS_CONFIRMATION_TEXT,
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

    const summary = await getUserPlanAndCreditSummary(
      user.id,
      teamId ?? null,
    );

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
    const rateRes = await pool.query<{
      last_hour: string;
      last_day: string;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '1 hour')::text AS last_hour,
         COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '24 hours')::text AS last_day
       FROM rights_confirmations
       WHERE user_id = $1 AND source_type = 'link'`,
      [user.id],
    );
    const lastHour = Number.parseInt(rateRes.rows[0]?.last_hour ?? "0", 10) || 0;
    const lastDay = Number.parseInt(rateRes.rows[0]?.last_day ?? "0", 10) || 0;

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

    // Pre-queue DNS/SSRF check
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
    const projectRes = await pool.query<{ id: string }>(
      `INSERT INTO projects (
         user_id, team_id, title, source_type, source_url, lens, custom_prompt, status, source_r2_key
       )
       VALUES ($1, $2, $3, 'link', $4, $5, $6, 'ingesting', '')
       RETURNING id`,
      [
        user.id,
        summary.team?.id ?? null,
        initialTitle,
        classified.displayUrl,
        lens,
        customPrompt ?? null,
      ],
    );

    const projectId = projectRes.rows[0]!.id;

    await pool.query(
      `INSERT INTO rights_confirmations (
         user_id, project_id, source_type, source_url, checkbox_text_version, checkbox_text
       ) VALUES ($1, $2, 'link', $3, $4, $5)`,
      [
        user.id,
        projectId,
        classified.displayUrl,
        rightsTextVersion,
        RIGHTS_CONFIRMATION_TEXT,
      ],
    );

    try {
      await addMediaFastJob("link_import", {
        projectId,
        fetchUrl: classified.fetchUrl,
        displayUrl: classified.displayUrl,
        sourceKind: classified.sourceKind,
        maxFileSizeBytes: summary.planConfig.maxImportFileSizeBytes,
      });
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

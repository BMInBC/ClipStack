import { NextResponse } from "next/server";
import {
  type BrandKit,
  brandKitSchema,
  DEFAULT_BRAND_KIT,
  hasPlanFeature,
} from "@clipstack/shared";
import { getPresignedGetUrl } from "@clipstack/shared/storage";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import { getUserPlanAndCreditSummary } from "@/lib/workspace";

export async function GET(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const url = new URL(request.url);
    const scopeParam = url.searchParams.get("scope");
    const teamIdParam = url.searchParams.get("teamId");
    const summary = await getUserPlanAndCreditSummary(
      auth.user.id,
      scopeParam === "personal" ? null : teamIdParam || undefined,
    );

    const isTeamScope = Boolean(summary.team) && scopeParam !== "personal";

    const snap =
      isTeamScope && summary.team
        ? await db.collection(COLLECTIONS.teams).doc(summary.team.id).get()
        : await db.collection(COLLECTIONS.users).doc(auth.user.id).get();
    const rawKit = (snap.data()?.brand_kit ?? null) as Record<
      string,
      unknown
    > | null;

    const merged: BrandKit = brandKitSchema.parse({
      ...DEFAULT_BRAND_KIT,
      ...(rawKit ?? {}),
    });

    const logoUrl = merged.logoR2Key
      ? await getPresignedGetUrl(merged.logoR2Key, 3600).catch(() => null)
      : null;

    return NextResponse.json({
      brandKit: merged,
      logoUrl,
      planTier: summary.planTier,
      locked: !hasPlanFeature(summary.planTier, "brand_kits"),
      scope: isTeamScope ? "team" : "personal",
      team: summary.team,
      monthlyCreditsTotal: summary.monthlyCreditsTotal,
      usedCreditsThisMonth: summary.usedCreditsThisMonth,
    });
  } catch (err) {
    console.error("[GET /api/brand-kit]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load brand kit" },
      { status: 500 },
    );
  }
}

export async function PATCH(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const url = new URL(request.url);
    const scopeParam = url.searchParams.get("scope");
    const teamIdParam = url.searchParams.get("teamId");
    const summary = await getUserPlanAndCreditSummary(
      auth.user.id,
      scopeParam === "personal" ? null : teamIdParam || undefined,
    );

    if (!hasPlanFeature(summary.planTier, "brand_kits")) {
      return NextResponse.json(
        {
          error:
            "Custom Brand Kits require the Starter or Pro plan. Built-in caption styles remain available on Free.",
        },
        { status: 403 },
      );
    }

    const body = (await request.json()) as unknown;
    const parsed = brandKitSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid brand kit configuration", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const isTeamScope = Boolean(summary.team) && scopeParam !== "personal";
    if (isTeamScope && summary.team) {
      if (summary.team.role === "viewer") {
        return NextResponse.json(
          { error: "Viewers cannot edit the team Brand Kit." },
          { status: 403 },
        );
      }
      await db
        .collection(COLLECTIONS.teams)
        .doc(summary.team.id)
        .update({ brand_kit: parsed.data });
    } else {
      await db
        .collection(COLLECTIONS.users)
        .doc(auth.user.id)
        .update({ brand_kit: parsed.data });
    }

    const logoUrl = parsed.data.logoR2Key
      ? await getPresignedGetUrl(parsed.data.logoR2Key, 3600).catch(() => null)
      : null;

    return NextResponse.json({ brandKit: parsed.data, logoUrl });
  } catch (err) {
    console.error("[PATCH /api/brand-kit]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to update brand kit" },
      { status: 500 },
    );
  }
}

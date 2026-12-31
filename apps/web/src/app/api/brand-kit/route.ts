import { NextResponse } from "next/server";
import {
  type BrandKit,
  brandKitSchema,
  DEFAULT_BRAND_KIT,
  hasPlanFeature,
} from "@clipstack/shared";
import { getPresignedGetUrl } from "@clipstack/shared/storage";
import { evaluateAssetEditPermission } from "@/lib/asset-permissions";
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
    const requestedTeam =
      scopeParam === "team" || Boolean(teamIdParam)
        ? teamIdParam || undefined
        : null;
    const summary = await getUserPlanAndCreditSummary(
      auth.user.id,
      requestedTeam,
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

    const locked = !hasPlanFeature(summary.planTier, "brand_kits");
    const teamRole = isTeamScope && summary.team ? summary.team.role : "owner";
    const canEdit =
      !locked && (!isTeamScope || teamRole === "owner" || teamRole === "editor");

    return NextResponse.json({
      brandKit: merged,
      logoUrl,
      planTier: summary.planTier,
      locked,
      canEdit,
      teamRole,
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
    const requestedTeam =
      scopeParam === "team" || Boolean(teamIdParam)
        ? teamIdParam || undefined
        : null;
    const summary = await getUserPlanAndCreditSummary(
      auth.user.id,
      requestedTeam,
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
      const perm = evaluateAssetEditPermission({ role: summary.team.role });
      if (!perm.allowed) {
        return NextResponse.json(
          { error: "Only team owners and editors can edit the team Brand Kit." },
          { status: 403 },
        );
      }
    }

    const expectedPrefix =
      isTeamScope && summary.team
        ? `brand-kits/team-${summary.team.id}/`
        : `brand-kits/user-${auth.user.id}/`;
    if (
      parsed.data.logoR2Key &&
      !parsed.data.logoR2Key.startsWith(expectedPrefix)
    ) {
      return NextResponse.json(
        { error: "Invalid logo reference for this workspace." },
        { status: 403 },
      );
    }

    if (isTeamScope && summary.team) {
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

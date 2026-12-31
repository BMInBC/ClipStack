import { NextResponse } from "next/server";
import { CAPTION_PRESETS } from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";

/**
 * Minimum real multi-user export thresholds before surfacing "Popular on ClipStack".
 * Never fake popularity when real data is below these thresholds.
 */
const POPULAR_MIN_DISTINCT_USERS = 25;
const POPULAR_MIN_TOTAL_EXPORTS = 100;

export async function GET(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const [userExportsSnap, globalExportsSnap] = await Promise.all([
      db
        .collection(COLLECTIONS.exportEvents)
        .where("user_id", "==", auth.user.id)
        .limit(500)
        .get(),
      db.collection(COLLECTIONS.exportEvents).limit(1000).get(),
    ]);

    const userCounts = new Map<string, number>();
    for (const doc of userExportsSnap.docs) {
      const styleId = doc.data()?.caption_style_id;
      if (typeof styleId === "string" && styleId.trim()) {
        userCounts.set(styleId, (userCounts.get(styleId) ?? 0) + 1);
      }
    }

    const mostUsedByUser = Array.from(userCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([styleId, count]) => ({ styleId, count }));

    // Aggregate global usage across distinct users; ONLY return if real thresholds are met.
    const distinctUsers = new Set<string>();
    const globalCounts = new Map<string, number>();
    let totalTrackedExports = 0;
    for (const doc of globalExportsSnap.docs) {
      const d = doc.data();
      const styleId =
        typeof d?.caption_style_id === "string" ? d.caption_style_id.trim() : "";
      const uid = typeof d?.user_id === "string" ? d.user_id.trim() : "";
      if (!styleId || !(styleId in CAPTION_PRESETS)) continue;
      if (uid) distinctUsers.add(uid);
      globalCounts.set(styleId, (globalCounts.get(styleId) ?? 0) + 1);
      totalTrackedExports += 1;
    }

    const popularQualified =
      distinctUsers.size >= POPULAR_MIN_DISTINCT_USERS &&
      totalTrackedExports >= POPULAR_MIN_TOTAL_EXPORTS;

    const popularOnClipStack = popularQualified
      ? Array.from(globalCounts.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 4)
          .map(([styleId, count]) => ({ styleId, count }))
      : [];

    return NextResponse.json({
      mostUsedByUser,
      popularOnClipStack,
      popularQualified,
    });
  } catch (err) {
    console.error("[GET /api/caption-styles/stats]", err);
    return NextResponse.json(
      {
        mostUsedByUser: [],
        popularOnClipStack: [],
        popularQualified: false,
      },
      { status: 200 },
    );
  }
}

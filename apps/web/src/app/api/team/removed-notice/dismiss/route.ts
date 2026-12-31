import { NextResponse } from "next/server";
import { nowIso } from "@clipstack/shared/firestore";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";

export async function POST(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const userRef = db.collection(COLLECTIONS.users).doc(auth.user.id);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(userRef);
      if (!snap.exists) return;
      const raw = snap.data()?.removed_team_notice;
      if (!raw || typeof raw !== "object") return;
      const notice = raw as Record<string, unknown>;
      if (notice.dismissed_at) return;
      tx.update(userRef, {
        removed_team_notice: {
          ...notice,
          dismissed_at: nowIso(),
        },
      });
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[POST /api/team/removed-notice/dismiss]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to dismiss notice" },
      { status: 500 },
    );
  }
}

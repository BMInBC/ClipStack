import { NextResponse } from "next/server";
import { nowIso } from "@clipstack/shared/firestore";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import { cancelClipRenderInQueue } from "@/lib/redis";
import {
  requireProjectRole,
  resolveProjectAccess,
} from "@/lib/workspace";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const { id: clipId } = await context.params;
    const clipRef = db.collection(COLLECTIONS.clips).doc(clipId);
    const initialSnap = await clipRef.get();
    if (!initialSnap.exists) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const projectId = String(initialSnap.data()?.project_id ?? "");

    // Enforce workspace / team permissions strictly on the server
    const access = await resolveProjectAccess(auth.user.id, projectId);
    if (!access) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const roleErr = requireProjectRole(access.role, ["owner", "editor"]);
    if (roleErr) return roleErr;

    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(clipRef);
      if (!snap.exists) {
        return { kind: "not_found" as const };
      }
      const data = snap.data() as Record<string, unknown>;
      const status = String(data.status ?? "draft");
      const hasPreviousExport =
        typeof data.output_r2_key === "string" &&
        data.output_r2_key.trim().length > 0;

      // If the export finished right as the user clicked cancel, handle cleanly
      // without removing the completed file or its export event.
      if (status === "completed") {
        return {
          kind: "already_completed" as const,
          restoredStatus: "completed" as const,
          hasPreviousExport: true,
        };
      }

      if (status !== "queued" && status !== "rendering") {
        return {
          kind: "not_running" as const,
          restoredStatus: status,
          hasPreviousExport,
        };
      }

      const activeRenderId =
        typeof data.active_render_id === "string" &&
        data.active_render_id.trim().length > 0
          ? data.active_render_id.trim()
          : null;

      // Restore previous completed export if one exists; otherwise return to draft.
      const restoredStatus = hasPreviousExport ? "completed" : "draft";
      const cancelledAt = nowIso();

      tx.update(clipRef, {
        status: restoredStatus,
        active_render_id: null,
        render_cancelled_at: cancelledAt,
        error_message: null,
      });

      // Remove the export event so a cancelled export does NOT count toward the daily limit.
      if (activeRenderId) {
        tx.delete(db.collection(COLLECTIONS.exportEvents).doc(activeRenderId));
      }

      return {
        kind: "cancelled" as const,
        restoredStatus,
        hasPreviousExport,
        cancelledRenderId: activeRenderId,
        cancelledAt,
      };
    });

    if (outcome.kind === "not_found") {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }

    if (outcome.kind === "already_completed") {
      return NextResponse.json({
        clipId,
        status: "already_completed",
        clipStatus: "completed",
        message: "Export finished just before cancellation.",
      });
    }

    if (outcome.kind === "not_running") {
      return NextResponse.json({
        clipId,
        status: "not_running",
        clipStatus: outcome.restoredStatus,
      });
    }

    const queueRes = await cancelClipRenderInQueue(
      clipId,
      outcome.cancelledRenderId,
    );

    return NextResponse.json({
      clipId,
      status: "cancelled",
      clipStatus: outcome.restoredStatus,
      hasPreviousExport: outcome.hasPreviousExport,
      cancelledAt: outcome.cancelledAt,
      removedQueuedJobs: queueRes.removedQueuedJobs,
      hadActiveJob: queueRes.hadActiveJob,
      message: "Export cancelled",
    });
  } catch (err) {
    console.error("[POST /api/clips/[id]/render/cancel]", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : "Failed to cancel export",
      },
      { status: 500 },
    );
  }
}

import { NextResponse } from "next/server";
import { projectEventsChannel } from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import { createRedisClient } from "@/lib/redis";
import { createProjectEventsStream } from "@/lib/sse-events";
import { resolveProjectAccess } from "@/lib/workspace";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const auth = await requireAuthenticatedUser(request);
  if (auth.response) return auth.response;

  const { id } = await context.params;
  const access = await resolveProjectAccess(auth.user.id, id);
  if (!access) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  const stream = createProjectEventsStream({
    projectId: id,
    channel: projectEventsChannel(id),
    signal: request.signal,
    createSubscriber: () => createRedisClient("web:redis:sse"),
    loadInitialSnapshot: async (projectId) => {
      const snap = await db.collection(COLLECTIONS.projects).doc(projectId).get();
      if (!snap.exists) return null;
      const d = snap.data() as Record<string, unknown>;
      return {
        status: String(d.status ?? "uploading"),
        error_message: typeof d.error_message === "string" ? d.error_message : null,
        progress_percent:
          typeof d.progress_percent === "number" ? d.progress_percent : null,
        progress_label:
          typeof d.progress_label === "string" ? d.progress_label : null,
        pipeline_run_id:
          typeof d.pipeline_run_id === "string" ? d.pipeline_run_id : null,
      };
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

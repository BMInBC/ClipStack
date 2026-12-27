import { NextResponse } from "next/server";
import { projectEventsChannel } from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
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
      const current = await pool.query<{
        status: string;
        error_message: string | null;
        progress_percent: number | null;
        progress_label: string | null;
        pipeline_run_id: string | null;
      }>(
        "SELECT status, error_message, progress_percent, progress_label, pipeline_run_id FROM projects WHERE id = $1",
        [projectId],
      );
      return current.rows[0] ?? null;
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

import { NextResponse } from "next/server";
import { projectEventsChannel } from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { pool } from "@/lib/db";
import { createRedisClient } from "@/lib/redis";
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

  const channel = projectEventsChannel(id);
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    start(controller) {
      const sub = createRedisClient();
      let closed = false;

      const send = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        sub.unsubscribe(channel).catch(() => {});
        sub.quit().catch(() => {});
        try {
          controller.close();
        } catch {
          // stream already closed
        }
      };

      send(`event: connected\ndata: ${JSON.stringify({ projectId: id })}\n\n`);

      const heartbeat = setInterval(() => {
        send(`: keepalive ${Date.now()}\n\n`);
      }, 15000);

      sub
        .subscribe(channel)
        .then(async () => {
          if (closed) return;
          const current = await pool.query<{
            status: string;
            error_message: string | null;
            progress_percent: number | null;
            progress_label: string | null;
          }>(
            "SELECT status, error_message, progress_percent, progress_label FROM projects WHERE id = $1",
            [id],
          );
          const row = current.rows[0];
          if (row && !closed) {
            send(
              `data: ${JSON.stringify({
                type: "project.status",
                projectId: id,
                status: row.status,
                errorMessage: row.error_message,
                ...(typeof row.progress_percent === "number"
                  ? { percent: row.progress_percent }
                  : {}),
                ...(row.progress_label
                  ? { stageLabel: row.progress_label }
                  : {}),
                timestamp: new Date().toISOString(),
              })}\n\n`,
            );
          }
        })
        .catch((err) => {
          console.error("[SSE subscribe error]", err);
          cleanup();
        });

      sub.on("message", (_ch, message) => {
        send(`data: ${message}\n\n`);
      });

      request.signal.addEventListener("abort", cleanup);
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

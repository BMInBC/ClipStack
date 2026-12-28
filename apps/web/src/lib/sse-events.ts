export interface RedisSubscriberLike {
  subscribe(channel: string): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
  quit(): Promise<unknown>;
  disconnect(): void;
  on(event: "message", listener: (channel: string, message: string) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  removeAllListeners(event?: string): unknown;
}

export interface ProjectStatusSnapshot {
  status: string;
  error_message: string | null;
  progress_percent: number | null;
  progress_label: string | null;
  pipeline_run_id?: string | null;
}

export interface CreateProjectEventsStreamOptions {
  projectId: string;
  channel: string;
  signal: AbortSignal;
  createSubscriber: () => RedisSubscriberLike;
  loadInitialSnapshot: (projectId: string) => Promise<ProjectStatusSnapshot | null>;
  heartbeatMs?: number;
  maxDurationMs?: number;
}

/**
 * Creates an SSE ReadableStream backed by a per-stream Redis pub/sub client
 * that always attaches an error handler and closes its Redis connection on
 * client abort, stream cancel, enqueue failure, or Redis error.
 */
export function createProjectEventsStream(
  opts: CreateProjectEventsStreamOptions,
): ReadableStream<Uint8Array> {
  const {
    projectId,
    channel,
    signal,
    createSubscriber,
    loadInitialSnapshot,
    heartbeatMs = 15_000,
    maxDurationMs = 240_000,
  } = opts;
  const encoder = new TextEncoder();

  let cleanupRef: (() => void) | null = null;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (signal.aborted) {
        try {
          controller.close();
        } catch {
          // already closed
        }
        return;
      }

      const sub = createSubscriber();
      let closed = false;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        if (maxDurationTimer) clearTimeout(maxDurationTimer);
        signal.removeEventListener("abort", cleanup);
        sub.removeAllListeners("message");
        sub.removeAllListeners("error");
        // Keep a no-op error listener while tearing down so late socket errors
        // never surface as unhandled 'error' events.
        sub.on("error", () => {});
        sub.unsubscribe(channel).catch(() => {});
        sub
          .quit()
          .catch(() => {
            try {
              sub.disconnect();
            } catch {
              // already disconnected
            }
          });
        try {
          controller.close();
        } catch {
          // stream already closed
        }
      };
      cleanupRef = cleanup;

      const send = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          cleanup();
        }
      };

      sub.on("error", (err) => {
        console.error("[SSE redis error]", err.message);
        cleanup();
      });

      send(
        `event: connected\ndata: ${JSON.stringify({ projectId })}\n\n`,
      );

      const heartbeat = setInterval(() => {
        send(`: keepalive ${Date.now()}\n\n`);
      }, heartbeatMs);
      heartbeat.unref?.();

      const maxDurationTimer =
        maxDurationMs > 0
          ? setTimeout(() => {
              send(`: reconnect\n\n`);
              cleanup();
            }, maxDurationMs)
          : null;
      maxDurationTimer?.unref?.();

      sub
        .subscribe(channel)
        .then(async () => {
          if (closed) return;
          const row = await loadInitialSnapshot(projectId);
          if (row && !closed) {
            send(
              `data: ${JSON.stringify({
                type: "project.status",
                projectId,
                status: row.status,
                errorMessage: row.error_message,
                ...(typeof row.progress_percent === "number"
                  ? { percent: row.progress_percent }
                  : {}),
                ...(row.progress_label
                  ? { stageLabel: row.progress_label }
                  : {}),
                ...(row.pipeline_run_id ? { runId: row.pipeline_run_id } : {}),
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

      signal.addEventListener("abort", cleanup, { once: true });
    },
    cancel() {
      cleanupRef?.();
    },
  });
}

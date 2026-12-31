"use client";

import { useState, type FormEvent } from "react";
import { Icon } from "@iconify/react";

export interface ClipDownloadFeedbackCardProps {
  clipId: string;
  projectId: string;
  clipTitle?: string;
  onDismiss: () => void;
}

/**
 * Non-blocking, easy-to-dismiss post-download feedback toast.
 * Asks "How was this clip?" with thumbs up/down, optional comment, and an
 * unticked public-consent checkbox. Never blocks downloads.
 */
export function ClipDownloadFeedbackCard({
  clipId,
  projectId,
  clipTitle,
  onDismiss,
}: ClipDownloadFeedbackCardProps) {
  const [thumb, setThumb] = useState<"up" | "down" | null>(null);
  const [comment, setComment] = useState("");
  const [publicConsent, setPublicConsent] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!thumb && !comment.trim()) {
      setErrorMsg("Pick thumbs up/down or add a quick note.");
      return;
    }
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          feedbackKind: "clip_download",
          clipId,
          projectId,
          thumb,
          comment: comment.trim(),
          publicConsent,
          sourcePage: `/projects/${projectId}`,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        throw new Error(data.error || "Could not send feedback.");
      }
      setSubmitted(true);
      setTimeout(onDismiss, 2200);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Could not send feedback.",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-4 right-4 z-40 w-[340px] max-w-[calc(100vw-2rem)] rounded-2xl border border-[var(--surface-border)] bg-[var(--surface-card)] p-4 shadow-xl"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-geist text-sm font-semibold text-[var(--text-main)]">
            How was this clip?
          </p>
          {clipTitle && (
            <p className="truncate text-[11px] text-[var(--text-muted)]">
              {clipTitle}
            </p>
          )}
        </div>
        <button
          type="button"
          aria-label="Dismiss feedback"
          onClick={onDismiss}
          className="-mr-1 -mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-black/10 hover:text-[var(--text-main)] dark:hover:bg-white/10"
        >
          <Icon icon="solar:close-circle-linear" className="h-4 w-4" />
        </button>
      </div>

      {submitted ? (
        <p className="mt-2.5 text-xs font-medium text-emerald-600">
          Thanks! Your feedback was sent to the founder inbox.
        </p>
      ) : (
        <form onSubmit={handleSubmit} className="mt-3 space-y-2.5">
          <div className="flex items-center gap-2">
            <button
              type="button"
              aria-pressed={thumb === "up"}
              onClick={() => setThumb("up")}
              className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition ${
                thumb === "up"
                  ? "border-emerald-500 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                  : "border-[var(--surface-border)] bg-[var(--surface-raised)] text-[var(--text-main)] hover:border-emerald-500/60"
              }`}
            >
              <Icon icon="solar:like-linear" className="h-4 w-4" />
              <span>Thumbs up</span>
            </button>
            <button
              type="button"
              aria-pressed={thumb === "down"}
              onClick={() => setThumb("down")}
              className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition ${
                thumb === "down"
                  ? "border-[#f2503f] bg-[#f2503f]/15 text-[#f2503f]"
                  : "border-[var(--surface-border)] bg-[var(--surface-raised)] text-[var(--text-main)] hover:border-[#f2503f]/60"
              }`}
            >
              <Icon icon="solar:dislike-linear" className="h-4 w-4" />
              <span>Thumbs down</span>
            </button>
          </div>

          <textarea
            rows={2}
            maxLength={4000}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            placeholder="Optional comment..."
            className="w-full rounded-xl border border-[var(--surface-border)] bg-[var(--surface-raised)] px-3 py-1.5 text-xs text-[var(--text-main)] placeholder:text-[var(--text-muted)]/70 focus:border-[#f2503f] focus:outline-none"
          />

          <label className="flex cursor-pointer items-start gap-2 text-[11px] text-[var(--text-muted)]">
            <input
              type="checkbox"
              checked={publicConsent}
              onChange={(e) => setPublicConsent(e.target.checked)}
              className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded border-[var(--surface-border)] accent-[#f2503f]"
            />
            <span>You can show my review publicly.</span>
          </label>

          {errorMsg && (
            <p className="text-[11px] font-medium text-red-600">{errorMsg}</p>
          )}

          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={onDismiss}
              className="rounded-full px-3 py-1 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text-main)]"
            >
              Dismiss
            </button>
            <button
              type="submit"
              disabled={submitting || (!thumb && !comment.trim())}
              className="btn-coral rounded-full px-4 py-1 text-[11px] font-semibold disabled:opacity-45"
            >
              {submitting ? "Sending..." : "Send"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

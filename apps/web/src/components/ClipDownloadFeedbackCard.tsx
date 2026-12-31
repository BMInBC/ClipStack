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
              <svg
                viewBox="0 0 24 24"
                aria-hidden="true"
                className="h-4 w-4 shrink-0"
                fill="none"
                stroke="currentColor"
                strokeLinecap="round"
                strokeWidth="1.5"
              >
                <path d="M3 21.5127V10.2341" />
                <path d="M3 10.2342L3.9716 21.4707C3.99621 21.7553 3.77207 22 3.48671 22C3.21791 22 3 21.7818 3 21.5127" />
                <path d="M13.9946 5.22145C14.1022 4.56438 14.0715 3.89203 13.9043 3.24756" />
                <path d="M8.59609 22C7.73231 22 7.01201 21.3386 6.93752 20.4771L6.12535 11.0844C6.07919 10.5506 6.29223 10.027 6.69789 9.67749L8.13663 8.43769C8.80416 7.86246 9.44635 7.24017 9.8617 6.46261C10.146 5.93045 10.3664 5.36723 10.5178 4.78374L10.9935 2.94989C11.0856 2.59473 11.3342 2.29611 11.6739 2.13239C11.9826 1.98365 12.3399 1.95918 12.6673 2.06435L12.8123 2.11093C13.354 2.28495 13.7659 2.71364 13.9044 3.24753" />
                <path d="M13.9951 5.22135L13.3325 9.26591C13.2493 9.77321 13.6404 10.2341 14.1539 10.2341H19.335" />
                <path d="M19.3351 10.2342C20.3681 10.2342 21.1517 11.1662 20.9755 12.1852L20.27 16.265C19.6976 19.5744 16.7266 22 13.2453 22H8.59668" />
              </svg>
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
              <svg
                viewBox="0 0 24 24"
                aria-hidden="true"
                className="h-4 w-4 shrink-0"
                fill="none"
                stroke="currentColor"
                strokeLinecap="round"
                strokeWidth="1.5"
              >
                <path d="M3 2.48733V13.7659" />
                <path d="M3 13.7658L3.9716 2.52928C3.99621 2.24466 3.77207 2 3.48671 2C3.21791 2 3 2.21815 3 2.48726" />
                <path d="M13.9946 18.7785C14.1022 19.4356 14.0715 20.108 13.9043 20.7524" />
                <path d="M8.59609 2C7.73231 2 7.01201 2.66139 6.93752 3.52293L6.12535 12.9156C6.07919 13.4494 6.29223 13.973 6.69789 14.3225L8.13663 15.5623C8.80416 16.1375 9.44635 16.7598 9.8617 17.5374C10.146 18.0695 10.3664 18.6328 10.5178 19.2163L10.9935 21.0501C11.0856 21.4053 11.3342 21.7039 11.6739 21.8676C11.9826 22.0163 12.3399 22.0408 12.6673 21.9356L12.8123 21.8891C13.354 21.715 13.7659 21.2864 13.9044 20.7525" />
                <path d="M13.9951 18.7787L13.3325 14.7341C13.2493 14.2268 13.6404 13.7659 14.1539 13.7659H19.335" />
                <path d="M19.3351 13.7658C20.3681 13.7658 21.1517 12.8338 20.9755 11.8148L20.27 7.73505C19.6976 4.42561 16.7266 2 13.2453 2H8.59668" />
              </svg>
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

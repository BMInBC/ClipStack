"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Icon } from "@iconify/react";

export interface FeedbackModalProps {
  open: boolean;
  mode: "general_feedback" | "milestone_review";
  sourcePage?: string;
  onClose: () => void;
  onSubmitted?: () => void;
}

export function FeedbackModal({
  open,
  mode,
  sourcePage,
  onClose,
  onSubmitted,
}: FeedbackModalProps) {
  const [starRating, setStarRating] = useState<number | null>(null);
  const [hoverStar, setHoverStar] = useState<number | null>(null);
  const [comment, setComment] = useState("");
  // Always unticked by default — never publish without explicit consent + admin approval
  const [publicConsent, setPublicConsent] = useState(false);
  const [website, setWebsite] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setStarRating(null);
    setHoverStar(null);
    setComment("");
    setPublicConsent(false);
    setWebsite("");
    setSubmitted(false);
    setErrorMsg(null);
  }, [open, mode]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const isMilestone = mode === "milestone_review";
  const displayStars = hoverStar ?? starRating ?? 0;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (isMilestone && !starRating) {
      setErrorMsg("Please choose a 1 to 5 star rating.");
      return;
    }
    if (!starRating && !comment.trim()) {
      setErrorMsg("Please select a star rating or write a short note.");
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          feedbackKind: mode,
          starRating,
          comment: comment.trim(),
          publicConsent,
          sourcePage: sourcePage || "studio",
          website,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        throw new Error(data.error || "Could not send feedback right now.");
      }
      setSubmitted(true);
      onSubmitted?.();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Could not send feedback right now.",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={isMilestone ? "Rate ClipStack" : "Give feedback"}
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-2xl border border-[var(--surface-border)] bg-[var(--surface-card)] p-5 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="font-geist text-base font-semibold text-[var(--text-main)]">
              {isMilestone
                ? "How would you rate ClipStack so far?"
                : "Give feedback"}
            </h2>
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">
              {isMilestone
                ? "You've downloaded 3 clips. Your honest rating helps us improve ClipStack."
                : "Share what's working, what's broken, or what you'd like to see next."}
            </p>
          </div>
          <button
            type="button"
            aria-label="Close feedback dialog"
            onClick={onClose}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-black/10 hover:text-[var(--text-main)] dark:hover:bg-white/10"
          >
            <Icon icon="solar:close-circle-linear" className="h-5 w-5" />
          </button>
        </div>

        {submitted ? (
          <div className="mt-5 space-y-4 py-3 text-center">
            <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600">
              <Icon icon="solar:check-circle-bold" className="h-6 w-6" />
            </div>
            <div>
              <p className="text-sm font-semibold text-[var(--text-main)]">
                Thanks for your feedback
              </p>
              <p className="mt-1 text-xs text-[var(--text-muted)]">
                Your note went straight to the founder inbox.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="btn-dark rounded-full px-5 py-2 text-xs font-semibold"
            >
              Done
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="mt-4 space-y-4">
            {/* Hidden honeypot for spam protection */}
            <input
              type="text"
              tabIndex={-1}
              autoComplete="off"
              value={website}
              onChange={(e) => setWebsite(e.target.value)}
              className="hidden"
              aria-hidden="true"
            />

            <div>
              <label className="block text-xs font-medium text-[var(--text-muted)]">
                {isMilestone ? "Rating (1–5 stars)" : "Rating (optional)"}
              </label>
              <div
                className="mt-1.5 flex items-center gap-1"
                onMouseLeave={() => setHoverStar(null)}
              >
                {[1, 2, 3, 4, 5].map((n) => {
                  const filled = n <= displayStars;
                  return (
                    <button
                      key={n}
                      type="button"
                      aria-label={`${n} star${n === 1 ? "" : "s"}`}
                      onMouseEnter={() => setHoverStar(n)}
                      onClick={() => setStarRating(n)}
                      className="flex h-10 w-10 items-center justify-center rounded-lg transition hover:bg-black/5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#f2503f] dark:hover:bg-white/10"
                    >
                      <Icon
                        icon={filled ? "solar:star-bold" : "solar:star-linear"}
                        className={`h-6 w-6 transition-colors ${
                          filled
                            ? "text-amber-400"
                            : "text-[var(--text-muted)]/60"
                        }`}
                      />
                    </button>
                  );
                })}
                {starRating && (
                  <span className="ml-2 text-xs font-medium text-[var(--text-muted)]">
                    {starRating}/5
                  </span>
                )}
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-[var(--text-muted)]">
                Comment {isMilestone ? "(optional)" : ""}
              </label>
              <textarea
                rows={3}
                maxLength={4000}
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                placeholder="Tell us what worked well or what we should improve..."
                className="mt-1.5 w-full rounded-xl border border-[var(--surface-border)] bg-[var(--surface-raised)] px-3 py-2 text-sm text-[var(--text-main)] placeholder:text-[var(--text-muted)]/70 focus:border-[#f2503f] focus:outline-none"
              />
            </div>

            <label className="flex cursor-pointer items-start gap-2.5 text-xs text-[var(--text-muted)]">
              <input
                type="checkbox"
                checked={publicConsent}
                onChange={(e) => setPublicConsent(e.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 rounded border-[var(--surface-border)] accent-[#f2503f]"
              />
              <span>You can show my review publicly.</span>
            </label>

            {errorMsg && (
              <p className="rounded-xl border border-red-300/60 bg-red-500/10 px-3 py-2 text-xs font-medium text-red-600">
                {errorMsg}
              </p>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={submitting}
                onClick={onClose}
                className="rounded-full border border-[var(--surface-border)] bg-[var(--surface-card)] px-4 py-2 text-xs font-medium text-[var(--text-muted)] transition hover:text-[var(--text-main)]"
              >
                {isMilestone ? "Not now" : "Cancel"}
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="btn-coral rounded-full px-5 py-2 text-xs font-semibold disabled:opacity-50"
              >
                {submitting ? "Sending..." : "Send feedback"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

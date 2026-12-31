"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Icon } from "@iconify/react";
import { FOUNDER_CONTACT_EMAIL } from "@clipstack/shared";
import { useAuth } from "@/components/AuthProvider";

interface FounderMessageModalProps {
  open: boolean;
  onClose: () => void;
  sourcePage?: string;
}

export function FounderMessageModal({
  open,
  onClose,
  sourcePage,
}: FounderMessageModalProps) {
  const { firebaseUser, profile } = useAuth();
  const [senderName, setSenderName] = useState("");
  const [senderEmail, setSenderEmail] = useState("");
  const [subject, setSubject] = useState("");
  const [message, setMessage] = useState("");
  const [website, setWebsite] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submittedId, setSubmittedId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const prefillEmail = profile?.email || firebaseUser?.email || "";
    if (prefillEmail) {
      setSenderEmail((prev) => prev || prefillEmail);
    }
    const prefillName = firebaseUser?.displayName?.trim() || "";
    if (prefillName) {
      setSenderName((prev) => prev || prefillName);
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose, profile?.email, firebaseUser?.email, firebaseUser?.displayName]);

  if (!open) return null;

  const handleClose = () => {
    setErrorMsg(null);
    onClose();
  };

  const handleReset = () => {
    setSubmittedId(null);
    setSubject("");
    setMessage("");
    setErrorMsg(null);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setErrorMsg(null);
    setSubmitting(true);

    try {
      const res = await fetch("/api/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          senderName,
          senderEmail,
          subject,
          message,
          sourcePage,
          website,
        }),
      });
      const data = (await res.json()) as {
        messageId?: string;
        error?: string;
      };
      if (!res.ok || !data.messageId) {
        throw new Error(data.error || "Failed to send message");
      }

      setSubmittedId(data.messageId);
      setSubject("");
      setMessage("");
      setWebsite("");
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to send message",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="founder-msg-title"
      onClick={handleClose}
    >
      <div
        className="relative w-full max-w-lg rounded-[28px] border border-black/10 bg-white p-6 text-[#111111] shadow-2xl dark:border-[var(--surface-border)] dark:bg-[var(--surface-card)] dark:text-[var(--text-main)] sm:p-8"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={handleClose}
          aria-label="Close modal"
          className="absolute right-5 top-5 flex h-8 w-8 items-center justify-center rounded-full border border-black/10 text-[#6f6f6d] transition hover:border-[#f2503f]/40 hover:text-[#111111] dark:border-[var(--surface-border)] dark:text-[var(--text-muted)] dark:hover:text-[var(--text-main)]"
        >
          <Icon icon="solar:close-circle-linear" className="h-5 w-5" />
        </button>

        <p className="font-script text-[18px] text-[#f2503f]">
          ( direct line )
        </p>
        <h2
          id="founder-msg-title"
          className="mt-0.5 text-2xl font-medium tracking-[-0.03em] text-[#111111] dark:text-[var(--text-main)]"
        >
          Message the Founder
        </h2>
        <p className="mt-1.5 text-sm text-[#6f6f6d] dark:text-[var(--text-muted)]">
          Questions, feedback, or bug reports go straight to my inbox at{" "}
          <a
            href={`mailto:${FOUNDER_CONTACT_EMAIL}`}
            className="font-medium text-[#f2503f] underline underline-offset-2"
          >
            {FOUNDER_CONTACT_EMAIL}
          </a>
          .
        </p>

        {submittedId ? (
          <div className="mt-6 space-y-4">
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900 dark:border-emerald-500/40 dark:bg-emerald-500/10 dark:text-emerald-200">
              <p className="font-semibold">Message sent!</p>
              <p className="mt-1 text-xs">
                Thanks for reaching out. Your note is in the founder inbox
                {submittedId !== "ok" && (
                  <>
                    {" "}
                    (Ref:{" "}
                    <span className="font-mono-tech">{submittedId}</span>)
                  </>
                )}
                . I&apos;ll reply to{" "}
                <span className="font-medium">{senderEmail}</span>.
              </p>
            </div>
            <div className="flex flex-wrap justify-end gap-2.5">
              <button
                type="button"
                onClick={handleReset}
                className="rounded-full border border-black/15 px-4 py-2 text-xs font-medium text-[#111111] transition hover:border-[#f2503f]/40 dark:border-[var(--surface-border)] dark:text-[var(--text-main)]"
              >
                Send another
              </button>
              <button
                type="button"
                onClick={handleClose}
                className="rounded-full bg-[#111111] px-5 py-2 text-xs font-medium text-white transition hover:bg-[#222222] dark:bg-white dark:text-[#111111] dark:hover:bg-white/90"
              >
                Done
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="mt-5 space-y-3.5">
            {errorMsg && (
              <div className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700 dark:border-red-500/40 dark:bg-red-500/10 dark:text-red-300">
                {errorMsg}
              </div>
            )}

            <input
              type="text"
              name="website"
              value={website}
              onChange={(e) => setWebsite(e.target.value)}
              tabIndex={-1}
              autoComplete="off"
              aria-hidden="true"
              className="hidden"
            />

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="font-mono-tech text-[10px] font-semibold uppercase tracking-wider text-[#6f6f6d] dark:text-[var(--text-muted)]">
                  Your name
                </span>
                <input
                  type="text"
                  required
                  value={senderName}
                  onChange={(e) => setSenderName(e.target.value)}
                  placeholder="Alex Rivera"
                  className="mt-1 w-full rounded-xl border border-black/15 bg-[#ececea]/40 px-3.5 py-2.5 text-sm text-[#111111] outline-none transition focus:border-[#f2503f] focus:bg-white dark:border-[var(--surface-border)] dark:bg-[var(--surface-raised)] dark:text-[var(--text-main)] dark:focus:bg-[var(--surface-raised)]"
                />
              </label>

              <label className="block">
                <span className="font-mono-tech text-[10px] font-semibold uppercase tracking-wider text-[#6f6f6d] dark:text-[var(--text-muted)]">
                  Your email
                </span>
                <input
                  type="email"
                  required
                  value={senderEmail}
                  onChange={(e) => setSenderEmail(e.target.value)}
                  placeholder="you@example.com"
                  className="mt-1 w-full rounded-xl border border-black/15 bg-[#ececea]/40 px-3.5 py-2.5 text-sm text-[#111111] outline-none transition focus:border-[#f2503f] focus:bg-white dark:border-[var(--surface-border)] dark:bg-[var(--surface-raised)] dark:text-[var(--text-main)] dark:focus:bg-[var(--surface-raised)]"
                />
              </label>
            </div>

            <label className="block">
              <span className="font-mono-tech text-[10px] font-semibold uppercase tracking-wider text-[#6f6f6d] dark:text-[var(--text-muted)]">
                Topic / Subject (optional)
              </span>
              <input
                type="text"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                placeholder="Question about plans, feedback, or bug"
                className="mt-1 w-full rounded-xl border border-black/15 bg-[#ececea]/40 px-3.5 py-2.5 text-sm text-[#111111] outline-none transition focus:border-[#f2503f] focus:bg-white dark:border-[var(--surface-border)] dark:bg-[var(--surface-raised)] dark:text-[var(--text-main)] dark:focus:bg-[var(--surface-raised)]"
              />
            </label>

            <label className="block">
              <span className="font-mono-tech text-[10px] font-semibold uppercase tracking-wider text-[#6f6f6d] dark:text-[var(--text-muted)]">
                Message
              </span>
              <textarea
                required
                rows={4}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder="Tell me how I can help..."
                className="mt-1 w-full resize-y rounded-xl border border-black/15 bg-[#ececea]/40 px-3.5 py-2.5 text-sm text-[#111111] outline-none transition focus:border-[#f2503f] focus:bg-white dark:border-[var(--surface-border)] dark:bg-[var(--surface-raised)] dark:text-[var(--text-main)] dark:focus:bg-[var(--surface-raised)]"
              />
            </label>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <p className="text-[11px] text-[#6f6f6d] dark:text-[var(--text-muted)]">
                Prefer email? Write directly to{" "}
                <a
                  href={`mailto:${FOUNDER_CONTACT_EMAIL}`}
                  className="font-medium text-[#111111] underline underline-offset-2 hover:text-[#f2503f] dark:text-[var(--text-main)] dark:hover:text-[#f2503f]"
                >
                  {FOUNDER_CONTACT_EMAIL}
                </a>
              </p>
              <button
                type="submit"
                disabled={submitting}
                className="inline-flex items-center gap-1.5 rounded-full bg-[#111111] px-5 py-2.5 text-xs font-medium text-white transition hover:bg-[#222222] disabled:opacity-50 dark:bg-white dark:text-[#111111] dark:hover:bg-white/90"
              >
                <Icon
                  icon={
                    submitting
                      ? "solar:refresh-linear"
                      : "solar:plain-2-linear"
                  }
                  className={`h-3.5 w-3.5 ${submitting ? "animate-spin" : ""}`}
                />
                <span>{submitting ? "Sending..." : "Send message"}</span>
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

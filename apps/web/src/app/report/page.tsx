"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { Icon } from "@iconify/react";
import { getImportConfig, isAdminEmail } from "@clipstack/shared";
import { useAuth } from "@/components/AuthProvider";
import { ThemeToggle } from "@/components/ThemeToggle";

export default function ReportContentPage() {
  const { firebaseUser, profile } = useAuth();
  const cfg = getImportConfig();
  const displayEmail = profile?.email || firebaseUser?.email || "";
  const userIsAdmin = isAdminEmail(displayEmail);

  const [reporterName, setReporterName] = useState("");
  const [reporterEmail, setReporterEmail] = useState("");
  const [contentReference, setContentReference] = useState("");
  const [rightsClaim, setRightsClaim] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submittedId, setSubmittedId] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setErrorMsg(null);
    setSubmitting(true);

    try {
      const res = await fetch("/api/reports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reporterName,
          reporterEmail,
          contentReference,
          rightsClaim,
        }),
      });

      const data = (await res.json()) as { reportId?: string; error?: string };
      if (!res.ok || !data.reportId) {
        throw new Error(data.error || "Failed to submit report");
      }

      setSubmittedId(data.reportId);
      setReporterName("");
      setReporterEmail("");
      setContentReference("");
      setRightsClaim("");
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to submit report",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#ececea] text-[#111111]">
      <header className="mx-auto flex max-w-[884px] items-center justify-between px-5 py-6">
        <Link
          href="/"
          className="text-xl font-semibold tracking-tight text-[#f2503f]"
        >
          ClipStack<span className="text-[#111111]">.</span>
        </Link>
        <div className="flex items-center gap-3 text-sm text-[#6f6f6d]">
          <ThemeToggle compact />
          <Link href="/terms" className="hover:text-[#111111]">
            Terms of Use
          </Link>
          {userIsAdmin && (
            <Link
              href="/admin/reports"
              className="rounded-full border border-[#f2503f]/40 bg-[#f2503f]/10 px-3.5 py-1.5 text-xs font-semibold text-[#f2503f]"
            >
              Admin Moderation
            </Link>
          )}
          <Link
            href="/dashboard"
            className="rounded-full bg-[#111111] px-4 py-1.5 text-xs font-medium text-white"
          >
            Studio
          </Link>
        </div>
      </header>

      <main className="mx-auto max-w-[884px] px-5 pb-20 pt-4">
        <div className="grid gap-6 md:grid-cols-12">
          <section className="rounded-[28px] bg-white p-7 shadow-sm md:col-span-7 sm:p-9">
            <p className="font-script text-[18px] text-[#f2503f]">
              ( Rights Holder Notice )
            </p>
            <h1 className="mt-1 text-3xl font-medium tracking-[-0.03em]">
              Report Content
            </h1>
            <p className="mt-2 text-sm text-[#6f6f6d]">
              If a video or clip hosted in ClipStack infringes your copyright or
              was uploaded without permission, submit a report below for
              immediate admin review and file removal.
            </p>

            {submittedId && (
              <div className="mt-5 rounded-2xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900">
                <p className="font-semibold">
                  Report received (Reference: {submittedId})
                </p>
                <p className="mt-1 text-xs">
                  Our trust &amp; safety team will review this claim and remove
                  matching projects and source files immediately upon
                  verification.
                </p>
              </div>
            )}

            {errorMsg && (
              <div className="mt-5 rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
                {errorMsg}
              </div>
            )}

            <form onSubmit={handleSubmit} className="mt-6 space-y-4">
              <div>
                <label className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-[#6f6f6d]">
                  Your Full Name / Rights Holder
                </label>
                <input
                  type="text"
                  required
                  value={reporterName}
                  onChange={(e) => setReporterName(e.target.value)}
                  placeholder="Jane Doe or Acme Studios LLC"
                  className="mt-1.5 w-full rounded-xl border border-black/10 bg-[#ececea]/60 px-4 py-2.5 text-sm focus:border-[#f2503f] focus:bg-white focus:outline-none"
                />
              </div>

              <div>
                <label className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-[#6f6f6d]">
                  Contact Email
                </label>
                <input
                  type="email"
                  required
                  value={reporterEmail}
                  onChange={(e) => setReporterEmail(e.target.value)}
                  placeholder="legal@example.com"
                  className="mt-1.5 w-full rounded-xl border border-black/10 bg-[#ececea]/60 px-4 py-2.5 text-sm focus:border-[#f2503f] focus:bg-white focus:outline-none"
                />
              </div>

              <div>
                <label className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-[#6f6f6d]">
                  Project ID, Share URL, or Source File Link
                </label>
                <input
                  type="text"
                  required
                  value={contentReference}
                  onChange={(e) => setContentReference(e.target.value)}
                  placeholder="Paste project URL, project UUID, or source URL"
                  className="mt-1.5 w-full rounded-xl border border-black/10 bg-[#ececea]/60 px-4 py-2.5 text-sm focus:border-[#f2503f] focus:bg-white focus:outline-none"
                />
              </div>

              <div>
                <label className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-[#6f6f6d]">
                  Rights Claim &amp; Ownership Details
                </label>
                <textarea
                  required
                  rows={4}
                  value={rightsClaim}
                  onChange={(e) => setRightsClaim(e.target.value)}
                  placeholder="Identify the copyrighted work and confirm you are the rights owner or authorized agent."
                  className="mt-1.5 w-full rounded-xl border border-black/10 bg-[#ececea]/60 px-4 py-2.5 text-sm focus:border-[#f2503f] focus:bg-white focus:outline-none"
                />
              </div>

              <button
                type="submit"
                disabled={submitting}
                className="btn-dark inline-flex items-center gap-2 rounded-full px-6 py-3 text-sm font-medium disabled:opacity-50"
              >
                <Icon icon="solar:shield-warning-linear" className="h-4 w-4" />
                <span>{submitting ? "Submitting..." : "Submit Takedown Report"}</span>
              </button>
            </form>
          </section>

          <aside className="space-y-4 md:col-span-5">
            <div className="rounded-[28px] bg-[#111111] p-7 text-white">
              <p className="font-mono-tech text-[10px] uppercase tracking-wider text-white/50">
                Direct Rights Contact
              </p>
              <a
                href={`mailto:${cfg.rightsReportEmail}`}
                className="mt-2 block text-lg font-medium text-[#f2503f] underline underline-offset-4"
              >
                {cfg.rightsReportEmail}
              </a>
              <p className="mt-2 text-xs leading-relaxed text-white/70">
                Rights holders and authorized agents can email our designated
                takedown desk directly at the address above or submit the form.
              </p>
            </div>

            <div className="rounded-[28px] bg-white p-7 shadow-sm">
              <h2 className="text-base font-semibold text-[#111111]">
                Repeat-Infringer Policy
              </h2>
              <p className="mt-2 text-xs leading-relaxed text-[#6f6f6d]">
                Every upload and link import requires explicit rights
                confirmation and is logged per account. Upon a valid takedown
                report, ClipStack immediately deletes the project and all source
                and proxy files from storage. Accounts reaching{" "}
                <strong>{cfg.repeatInfringerThreshold}</strong> valid reports are
                automatically flagged for administrator suspension.
              </p>
              <Link
                href="/terms"
                className="mt-4 inline-flex text-xs font-medium text-[#f2503f] underline underline-offset-4"
              >
                Read full Terms of Use →
              </Link>
            </div>
          </aside>
        </div>
      </main>
    </div>
  );
}

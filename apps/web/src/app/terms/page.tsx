import Link from "next/link";
import { getImportConfig, PLAN_CONFIG } from "@clipstack/shared";
import { ThemeToggle } from "@/components/ThemeToggle";

export default function TermsPage() {
  const cfg = getImportConfig();

  return (
    <div className="min-h-screen bg-[#ececea] text-[#111111]">
      <header className="mx-auto flex max-w-[884px] items-center justify-between px-5 py-6">
        <Link
          href="/"
          className="text-xl font-semibold tracking-tight text-[#f2503f]"
        >
          ClipStack<span className="text-[#111111]">.</span>
        </Link>
        <div className="flex items-center gap-4 text-sm text-[#6f6f6d]">
          <ThemeToggle compact />
          <Link href="/report" className="hover:text-[#111111]">
            Report Content
          </Link>
          <Link
            href="/dashboard"
            className="rounded-full bg-[#111111] px-4 py-1.5 text-xs font-medium text-white"
          >
            Open Studio
          </Link>
        </div>
      </header>

      <main className="mx-auto max-w-[884px] px-5 pb-20 pt-6">
        <div className="rounded-[28px] bg-white p-8 shadow-sm sm:p-10">
          <p className="font-script text-[18px] text-[#f2503f]">
            ( Terms of Use )
          </p>
          <h1 className="mt-1 text-3xl font-medium tracking-[-0.03em] text-[#111111]">
            ClipStack Terms &amp; Content Rights Policy
          </h1>
          <p className="mt-2 text-sm text-[#6f6f6d]">
            Clear responsibilities for video uploads, link imports, commercial
            use, and rights enforcement.
          </p>

          <div className="mt-8 space-y-6 text-sm leading-relaxed text-[#3a3a38]">
            <section>
              <h2 className="text-base font-semibold text-[#111111]">
                1. Ownership, Permission &amp; Platform Terms
              </h2>
              <p className="mt-1.5">
                You are solely responsible for ensuring that you own the rights
                to, or have explicit permission and any required licenses for,
                every video you upload or import into ClipStack. Before every
                upload or link import, you must confirm:{" "}
                <em>&ldquo;I own this video or have permission to use it.&rdquo;</em>{" "}
                You are also responsible for following the terms of service of
                any platform or storage provider your content comes from.
              </p>
            </section>

            <section>
              <h2 className="text-base font-semibold text-[#111111]">
                2. Supported Import Sources
              </h2>
              <p className="mt-1.5">
                ClipStack supports direct file uploads on all plans, and
                server-side link imports on{" "}
                <strong>
                  {PLAN_CONFIG.starter.label} and {PLAN_CONFIG.pro.label}
                </strong>{" "}
                plans exclusively from direct HTTP/HTTPS video file URLs and
                public single-file share links from Google Drive or Dropbox.
                ClipStack does not extract or download videos from YouTube or
                blocked streaming platforms.
              </p>
            </section>

            <section>
              <h2 className="text-base font-semibold text-[#111111]">
                3. Commercial Use Rights by Plan
              </h2>
              <ul className="mt-1.5 list-disc space-y-1 pl-5">
                <li>
                  <strong>{PLAN_CONFIG.free.label}:</strong> Personal,
                  non-commercial use only ({PLAN_CONFIG.free.mediaRetentionDays}
                  -day source media retention).
                </li>
                <li>
                  <strong>
                    {PLAN_CONFIG.starter.label} &amp; {PLAN_CONFIG.pro.label}:
                  </strong>{" "}
                  Includes full commercial use rights for client, monetized, and
                  business publications.
                </li>
              </ul>
            </section>

            <section>
              <h2 className="text-base font-semibold text-[#111111]">
                4. Rights Takedowns &amp; Repeat-Infringer Policy
              </h2>
              <p className="mt-1.5">
                Rights holders can submit a removal request at any time via our{" "}
                <Link
                  href="/report"
                  className="font-medium text-[#f2503f] underline underline-offset-4"
                >
                  Report Content
                </Link>{" "}
                page or by contacting{" "}
                <a
                  href={`mailto:${cfg.rightsReportEmail}`}
                  className="font-medium text-[#111111] underline underline-offset-4"
                >
                  {cfg.rightsReportEmail}
                </a>
                . Valid reports result in immediate removal of the reported
                project and its source files. Accounts that accumulate{" "}
                {cfg.repeatInfringerThreshold} or more valid infringement
                reports are flagged as repeat infringers and may be suspended
                permanently.
              </p>
            </section>
          </div>
        </div>
      </main>
    </div>
  );
}

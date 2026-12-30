import Link from "next/link";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { isAdminEmail } from "@clipstack/shared";
import { resolveAuthenticatedSession } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function AdminLayout({
  children,
}: {
  children: ReactNode;
}) {
  const session = await resolveAuthenticatedSession();

  if (session.status === "unauthenticated") {
    redirect("/login?next=/admin/reports");
  }

  if (session.status === "unavailable") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-surface-page p-6 text-text-main">
        <div className="max-w-md rounded-[28px] border border-surface-border bg-surface-card p-8 text-center shadow-sm">
          <h1 className="text-xl font-semibold">Service Temporarily Unavailable</h1>
          <p className="mt-2 text-sm text-text-muted">
            Could not verify administrator permissions right now. Please try
            again in a moment.
          </p>
          <Link
            href="/dashboard"
            className="mt-5 inline-flex rounded-full bg-[#111111] px-5 py-2 text-xs font-medium text-white dark:bg-white dark:text-[#111111]"
          >
            Return to Dashboard
          </Link>
        </div>
      </div>
    );
  }

  if (!isAdminEmail(session.user.email)) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-surface-page p-6 text-text-main">
        <div className="max-w-md rounded-[28px] border border-surface-border bg-surface-card p-8 text-center shadow-sm">
          <h1 className="text-2xl font-medium">Admin Access Required</h1>
          <p className="mt-2 text-sm text-text-muted">
            This admin console is restricted to ClipStack administrators.
          </p>
          <Link
            href="/dashboard"
            className="mt-5 inline-flex rounded-full bg-[#111111] px-5 py-2 text-xs font-medium text-white dark:bg-white dark:text-[#111111]"
          >
            Return to Dashboard
          </Link>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}

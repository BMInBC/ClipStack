"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Icon } from "@iconify/react";
import { getPlanConfig, isAdminEmail } from "@clipstack/shared";
import { confirmCancelActiveUpload } from "@/lib/active-upload-guard";
import { useAuth } from "./AuthProvider";
import { LogoMark } from "./LogoMark";
import { ThemeToggle } from "./ThemeToggle";

const NAV_ITEMS = [
  { href: "/dashboard", label: "Dashboard", icon: "solar:widget-4-linear" },
  { href: "/settings", label: "Brand Kit", icon: "solar:palette-2-linear" },
  { href: "/team", label: "Team", icon: "solar:users-group-rounded-linear" },
  { href: "/billing", label: "Billing", icon: "solar:card-linear" },
  { href: "/", label: "Landing Page", icon: "solar:home-angle-linear" },
];

export function StudioNav() {
  const pathname = usePathname();
  const {
    firebaseUser,
    profile,
    planSummary,
    teamPlanSummary,
    activeWorkspaceId,
    setActiveWorkspaceId,
    signOut,
  } = useAuth();
  const effectiveTier = planSummary?.planTier ?? profile?.plan_tier ?? null;
  const tierLabel = effectiveTier ? getPlanConfig(effectiveTier).label : null;
  const activeTeamName =
    activeWorkspaceId && planSummary?.team?.name
      ? planSummary.team.name
      : null;
  const hasTeamWorkspace = Boolean(teamPlanSummary?.team);
  const displayEmail = profile?.email || firebaseUser?.email || "";
  const userIsAdmin = isAdminEmail(displayEmail);
  const navItems = userIsAdmin
    ? [
        ...NAV_ITEMS,
        {
          href: "/admin/reports",
          label: "Admin",
          icon: "solar:shield-warning-linear",
        },
      ]
    : NAV_ITEMS;

  return (
    <header className="sticky top-0 z-40 hairline-b bg-[#ececea]/90 backdrop-blur-xl">
      <div className="mx-auto flex h-16 max-w-[1600px] items-center justify-between gap-2 px-4 sm:px-6 lg:px-8">
        <div className="flex min-w-0 items-center gap-3 sm:gap-6">
          <LogoMark href="/dashboard" heightClass="h-[20px] sm:h-[25px]" />
          <span className="hidden h-5 w-px bg-black/10 sm:inline-block" />
          <nav className="flex min-w-0 items-center gap-1 overflow-x-auto rounded-full border border-black/10 bg-white/75 p-1">
            {navItems.map((item) => {
              const isActive =
                item.href === "/"
                  ? pathname === "/"
                  : pathname.startsWith(item.href);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={`inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-sm font-medium transition-all ${
                    isActive
                      ? "bg-[#111111] text-white shadow-sm"
                      : "text-[#6f6f6d] hover:bg-black/5 hover:text-[#111111]"
                  }`}
                >
                  <Icon icon={item.icon} className="h-4 w-4" />
                  <span>{item.label}</span>
                </Link>
              );
            })}
          </nav>
        </div>

        <div className="flex items-center gap-2.5">
          <ThemeToggle />
          {firebaseUser ? (
            <>
              {hasTeamWorkspace && teamPlanSummary?.team && (
                <select
                  aria-label="Active workspace"
                  value={activeWorkspaceId}
                  onChange={(e) => setActiveWorkspaceId(e.target.value)}
                  className="hidden max-w-[165px] cursor-pointer truncate rounded-full border border-black/10 bg-white px-2.5 py-1 text-xs font-medium text-[#111111] focus:border-[#f2503f] focus:outline-none md:inline-block"
                >
                  <option value="">Personal</option>
                  <option value={teamPlanSummary.team.id}>
                    {teamPlanSummary.team.name}
                  </option>
                </select>
              )}
              {planSummary && (
                <div
                  title={
                    activeTeamName
                      ? `${activeTeamName} shared credit pool`
                      : "Personal credit pool"
                  }
                  className="hidden items-center gap-1.5 rounded-full border border-black/10 bg-white px-3 py-1 text-xs font-medium text-[#111111] lg:inline-flex"
                >
                  <Icon icon="solar:bolt-linear" className="h-3.5 w-3.5 text-[#f2503f]" />
                  {activeTeamName && (
                    <span className="max-w-[110px] truncate text-[11px] font-semibold text-[#111111]">
                      {activeTeamName} ·
                    </span>
                  )}
                  <span className="font-mono-tech text-[11px]">
                    {planSummary.remainingCredits}/{planSummary.monthlyCreditsTotal} cr
                  </span>
                </div>
              )}
              <div className="hidden items-center gap-2 rounded-full border border-black/10 bg-white px-3 py-1 text-xs font-medium text-[#111111] md:inline-flex">
                <span className="h-1.5 w-1.5 rounded-full bg-[#2fe58a]" />
                <span className="max-w-[160px] truncate">{displayEmail}</span>
                {tierLabel && (
                  <span className="font-mono-tech rounded-full bg-[#f2503f] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white">
                    {tierLabel}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => {
                  if (!confirmCancelActiveUpload("Signing out")) return;
                  void signOut();
                }}
                className="inline-flex items-center gap-1.5 rounded-full border border-black/10 bg-white px-3 py-1.5 text-xs font-medium text-[#6f6f6d] transition hover:border-red-300 hover:bg-red-50 hover:text-red-600"
              >
                <Icon icon="solar:logout-2-linear" className="h-3.5 w-3.5" />
                <span>Sign out</span>
              </button>
            </>
          ) : (
            <Link
              href="/login"
              className="inline-flex items-center gap-1.5 rounded-full bg-[#111111] px-4 py-1.5 text-xs font-medium text-white transition hover:bg-[#222222]"
            >
              <Icon icon="solar:login-2-linear" className="h-3.5 w-3.5" />
              <span>Sign in</span>
            </Link>
          )}
        </div>
      </div>
    </header>
  );
}

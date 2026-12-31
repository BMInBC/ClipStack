"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { Icon } from "@iconify/react";
import { getPlanConfig, isAdminEmail } from "@clipstack/shared";
import { confirmCancelActiveUpload } from "@/lib/active-upload-guard";
import { useAuth, type ClientPlanSummary } from "./AuthProvider";
import { FeedbackModal } from "./FeedbackModal";
import { LogoMark } from "./LogoMark";
import { useTheme } from "./ThemeProvider";

interface NavItem {
  href: string;
  label: string;
  icon: string;
}

const PRIMARY_NAV_ITEMS: NavItem[] = [
  { href: "/dashboard", label: "Dashboard", icon: "solar:widget-4-linear" },
  { href: "/settings", label: "Brand Kit", icon: "solar:palette-2-linear" },
  { href: "/team", label: "Team", icon: "solar:users-group-rounded-linear" },
  { href: "/billing", label: "Billing", icon: "solar:card-linear" },
];

const LANDING_NAV_ITEM: NavItem = {
  href: "/",
  label: "Landing Page",
  icon: "solar:home-angle-linear",
};

const ADMIN_NAV_ITEM: NavItem = {
  href: "/admin/reports",
  label: "Admin",
  icon: "solar:shield-warning-linear",
};

type OpenMenu = "more" | "workspace" | "avatar" | "mobile" | null;

function isNavItemActive(pathname: string, href: string): boolean {
  return href === "/" ? pathname === "/" : pathname.startsWith(href);
}

function getEmailInitial(email: string): string {
  const trimmed = email.trim();
  if (!trimmed) return "U";
  const local = trimmed.split("@")[0] ?? trimmed;
  const firstAlpha = local.match(/[a-zA-Z0-9]/)?.[0];
  return (firstAlpha ?? trimmed[0] ?? "U").toUpperCase();
}

function getPlanLabel(summary: ClientPlanSummary | null, fallbackTier?: string | null): string {
  const tier = summary?.planTier ?? fallbackTier ?? "free";
  return getPlanConfig(tier as Parameters<typeof getPlanConfig>[0]).label;
}

export interface StudioNavViewProps {
  pathname: string;
  isSignedIn: boolean;
  displayEmail: string;
  userIsAdmin: boolean;
  tierLabel: string | null;
  planSummary: ClientPlanSummary | null;
  personalPlanSummary: ClientPlanSummary | null;
  teamPlanSummary: ClientPlanSummary | null;
  profilePlanTier?: string | null;
  activeWorkspaceId: string;
  onSelectWorkspace: (workspaceId: string) => void;
  onSignOut: () => void;
  initialOpenMenu?: OpenMenu;
}

export function StudioNav() {
  const pathname = usePathname();
  const {
    firebaseUser,
    profile,
    planSummary,
    personalPlanSummary,
    teamPlanSummary,
    activeWorkspaceId,
    setActiveWorkspaceId,
    signOut,
  } = useAuth();

  const displayEmail = profile?.email || firebaseUser?.email || "";
  const userIsAdmin = isAdminEmail(displayEmail);
  const effectiveTier = planSummary?.planTier ?? profile?.plan_tier ?? null;
  const tierLabel = effectiveTier ? getPlanConfig(effectiveTier).label : null;

  return (
    <StudioNavView
      pathname={pathname}
      isSignedIn={Boolean(firebaseUser)}
      displayEmail={displayEmail}
      userIsAdmin={userIsAdmin}
      tierLabel={tierLabel}
      planSummary={planSummary}
      personalPlanSummary={personalPlanSummary}
      teamPlanSummary={teamPlanSummary}
      profilePlanTier={profile?.plan_tier ?? null}
      activeWorkspaceId={activeWorkspaceId}
      onSelectWorkspace={setActiveWorkspaceId}
      onSignOut={() => void signOut()}
    />
  );
}

export function StudioNavView({
  pathname,
  isSignedIn,
  displayEmail,
  userIsAdmin,
  tierLabel,
  planSummary,
  personalPlanSummary,
  teamPlanSummary,
  profilePlanTier = null,
  activeWorkspaceId,
  onSelectWorkspace,
  onSignOut,
  initialOpenMenu = null,
}: StudioNavViewProps) {
  const { theme, mounted, toggleTheme } = useTheme();
  const isDark = mounted && theme === "dark";

  const [openMenu, setOpenMenu] = useState<OpenMenu>(initialOpenMenu);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const focusFirstOnOpenRef = useRef(false);
  const headerRef = useRef<HTMLElement | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const workspaceBtnRef = useRef<HTMLButtonElement | null>(null);
  const avatarBtnRef = useRef<HTMLButtonElement | null>(null);
  const mobileBtnRef = useRef<HTMLButtonElement | null>(null);
  const activeMenuRef = useRef<HTMLDivElement | null>(null);

  const avatarInitial = getEmailInitial(displayEmail);

  const activeWorkspaceName =
    activeWorkspaceId && planSummary?.team?.name
      ? planSummary.team.name
      : "Personal";

  const secondaryNavItems = useMemo<NavItem[]>(() => {
    const items: NavItem[] = [LANDING_NAV_ITEM];
    if (userIsAdmin) items.push(ADMIN_NAV_ITEM);
    return items;
  }, [userIsAdmin]);

  const allNavItems = useMemo<NavItem[]>(
    () => [...PRIMARY_NAV_ITEMS, ...secondaryNavItems],
    [secondaryNavItems],
  );

  // Links that collapse into "More" at md (768–1023px) so nothing ever wraps or overflows
  const mdOverflowItems = useMemo<NavItem[]>(
    () => PRIMARY_NAV_ITEMS.slice(2),
    [],
  );

  const isMoreActive =
    secondaryNavItems.some((item) => isNavItemActive(pathname, item.href));
  const isMdOverflowActive = mdOverflowItems.some((item) =>
    isNavItemActive(pathname, item.href),
  );

  const workspaces = useMemo(() => {
    const list: Array<{
      id: string;
      name: string;
      planLabel: string;
      remainingCredits: number | null;
      monthlyCreditsTotal: number | null;
      isTeam: boolean;
      role?: string;
    }> = [];

    const personal = personalPlanSummary ?? (!activeWorkspaceId ? planSummary : null);
    list.push({
      id: "",
      name: "Personal",
      planLabel: getPlanLabel(personal, profilePlanTier),
      remainingCredits: personal?.remainingCredits ?? null,
      monthlyCreditsTotal: personal?.monthlyCreditsTotal ?? null,
      isTeam: false,
    });

    if (teamPlanSummary?.team) {
      list.push({
        id: teamPlanSummary.team.id,
        name: teamPlanSummary.team.name,
        planLabel: getPlanLabel(teamPlanSummary),
        remainingCredits: teamPlanSummary.remainingCredits,
        monthlyCreditsTotal: teamPlanSummary.monthlyCreditsTotal,
        isTeam: true,
        role: teamPlanSummary.team.role,
      });
    }

    return list;
  }, [
    activeWorkspaceId,
    personalPlanSummary,
    planSummary,
    profilePlanTier,
    teamPlanSummary,
  ]);

  // Close menus on route change
  const prevPathnameRef = useRef(pathname);
  useEffect(() => {
    if (prevPathnameRef.current !== pathname) {
      prevPathnameRef.current = pathname;
      setOpenMenu(null);
    }
  }, [pathname]);

  const focusTriggerForMenu = useCallback((menu: OpenMenu) => {
    if (menu === "more") moreBtnRef.current?.focus();
    else if (menu === "workspace") workspaceBtnRef.current?.focus();
    else if (menu === "avatar") avatarBtnRef.current?.focus();
    else if (menu === "mobile") mobileBtnRef.current?.focus();
  }, []);

  // Close on outside click/touch or Escape
  useEffect(() => {
    if (!openMenu) return;

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (headerRef.current && target && !headerRef.current.contains(target)) {
        setOpenMenu(null);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        const prev = openMenu;
        setOpenMenu(null);
        focusTriggerForMenu(prev);
      }
    };

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [openMenu, focusTriggerForMenu]);

  // Focus first item when a menu opens via keyboard or click
  const handleMenuKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      const items = Array.from(
        e.currentTarget.querySelectorAll<HTMLElement>(
          '[role="menuitem"]:not([disabled]), [role="menuitemradio"]:not([disabled])',
        ),
      ).filter((el) => el.offsetParent !== null);

      if (items.length === 0) return;
      const currentIdx = items.indexOf(document.activeElement as HTMLElement);

      if (e.key === "ArrowDown") {
        e.preventDefault();
        const next = items[(currentIdx + 1) % items.length];
        next?.focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const prev = items[(currentIdx - 1 + items.length) % items.length];
        prev?.focus();
      } else if (e.key === "Home") {
        e.preventDefault();
        items[0]?.focus();
      } else if (e.key === "End") {
        e.preventDefault();
        items[items.length - 1]?.focus();
      }
    },
    [],
  );

  const toggleMenu = useCallback((menu: Exclude<OpenMenu, null>) => {
    focusFirstOnOpenRef.current = false;
    setOpenMenu((prev) => (prev === menu ? null : menu));
  }, []);

  const handleTriggerKeyDown = useCallback(
    (menu: Exclude<OpenMenu, null>) =>
      (e: ReactKeyboardEvent<HTMLButtonElement>) => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          focusFirstOnOpenRef.current = true;
          setOpenMenu(menu);
        }
      },
    [],
  );

  // Move focus to first menu item when opened with ArrowDown/ArrowUp
  useEffect(() => {
    if (!openMenu || !focusFirstOnOpenRef.current) return;
    focusFirstOnOpenRef.current = false;
    const container = activeMenuRef.current;
    if (!container) return;
    const first = Array.from(
      container.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not([disabled]), [role="menuitemradio"]:not([disabled])',
      ),
    ).find((el) => el.offsetParent !== null);
    first?.focus();
  }, [openMenu]);

  const handleSignOut = useCallback(() => {
    setOpenMenu(null);
    if (!confirmCancelActiveUpload("Signing out")) return;
    onSignOut();
  }, [onSignOut]);

  return (
    <>
    <header
      ref={headerRef}
      className="sticky top-0 z-40 hairline-b bg-[#ececea] dark:bg-[#0F0F11]"
    >
      <div className="mx-auto flex h-16 max-w-[1600px] items-center justify-between gap-2 px-2.5 sm:gap-3 sm:px-4 lg:px-8">
        {/* Left: Logo + Desktop/Tablet Nav */}
        <div className="flex min-w-0 items-center gap-2 sm:gap-3 lg:gap-5">
          <div className="shrink-0">
            <LogoMark href="/dashboard" heightClass="h-[18px] sm:h-[22px] lg:h-[24px]" />
          </div>
          <span
            aria-hidden="true"
            className="hidden h-5 w-px shrink-0 bg-black/10 dark:bg-white/15 md:inline-block"
          />

          {/* Tablet (md) + Desktop (lg+) Navigation Pill */}
          <nav
            aria-label="Primary"
            className="hidden items-center gap-0.5 rounded-full border border-black/10 bg-white/80 p-1 dark:border-white/12 dark:bg-white/[0.06] md:flex lg:gap-1"
          >
            {PRIMARY_NAV_ITEMS.map((item, idx) => {
              const isActive = isNavItemActive(pathname, item.href);
              // At md (768–1023px), items 2+ (Team, Billing) move into "More" to prevent wrapping/overflow
              const responsiveVisibility =
                idx >= 2 ? "hidden lg:inline-flex" : "inline-flex";
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={`${responsiveVisibility} shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1.5 text-sm font-medium transition-all lg:px-3 ${
                    isActive
                      ? "bg-[#111111] text-white shadow-sm dark:bg-white dark:text-[#111111]"
                      : "text-[#6f6f6d] hover:bg-black/5 hover:text-[#111111] dark:text-white/70 dark:hover:bg-white/10 dark:hover:text-white"
                  }`}
                >
                  <Icon icon={item.icon} className="h-4 w-4 shrink-0" />
                  <span>{item.label}</span>
                </Link>
              );
            })}

            {/* "More" Dropdown Trigger */}
            <div className="relative shrink-0">
              <button
                ref={moreBtnRef}
                type="button"
                aria-haspopup="menu"
                aria-expanded={openMenu === "more"}
                onClick={() => toggleMenu("more")}
                onKeyDown={handleTriggerKeyDown("more")}
                className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1.5 text-sm font-medium transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-[#f2503f] lg:px-3 ${
                  isMoreActive || (isMdOverflowActive && true)
                    ? isMoreActive
                      ? "bg-[#111111] text-white shadow-sm dark:bg-white dark:text-[#111111]"
                      : "bg-[#111111] text-white shadow-sm dark:bg-white dark:text-[#111111] lg:bg-transparent lg:text-[#6f6f6d] lg:shadow-none lg:hover:bg-black/5 lg:hover:text-[#111111] lg:dark:bg-transparent lg:dark:text-white/70 lg:dark:hover:bg-white/10 lg:dark:hover:text-white"
                    : "text-[#6f6f6d] hover:bg-black/5 hover:text-[#111111] dark:text-white/70 dark:hover:bg-white/10 dark:hover:text-white"
                }`}
              >
                <span>More</span>
                <Icon
                  icon="solar:alt-arrow-down-linear"
                  className={`h-3.5 w-3.5 shrink-0 transition-transform ${
                    openMenu === "more" ? "rotate-180" : ""
                  }`}
                />
              </button>

              {openMenu === "more" && (
                <div
                  ref={activeMenuRef}
                  role="menu"
                  aria-label="More navigation"
                  onKeyDown={handleMenuKeyDown}
                  className="absolute left-0 top-full z-50 mt-2 w-52 rounded-2xl border border-black/10 bg-white p-1.5 shadow-xl dark:border-white/12 dark:bg-[#161618]"
                >
                  {/* Overflowed primary items on md (hidden on lg+) */}
                  <div className="lg:hidden">
                    {mdOverflowItems.map((item) => {
                      const active = isNavItemActive(pathname, item.href);
                      return (
                        <Link
                          key={item.href}
                          href={item.href}
                          role="menuitem"
                          onClick={() => setOpenMenu(null)}
                          className={`flex items-center gap-2.5 whitespace-nowrap rounded-xl px-3 py-2 text-sm font-medium transition focus:outline-none focus-visible:ring-2 focus-visible:ring-[#f2503f] ${
                            active
                              ? "bg-[#111111] text-white dark:bg-white dark:text-[#111111]"
                              : "text-[#111111] hover:bg-black/5 dark:text-white/90 dark:hover:bg-white/10"
                          }`}
                        >
                          <Icon icon={item.icon} className="h-4 w-4 shrink-0" />
                          <span>{item.label}</span>
                        </Link>
                      );
                    })}
                    <div className="my-1 h-px bg-black/10 dark:bg-white/10" />
                  </div>

                  {secondaryNavItems.map((item) => {
                    const active = isNavItemActive(pathname, item.href);
                    return (
                      <Link
                        key={item.href}
                        href={item.href}
                        role="menuitem"
                        onClick={() => setOpenMenu(null)}
                        className={`flex items-center gap-2.5 whitespace-nowrap rounded-xl px-3 py-2 text-sm font-medium transition focus:outline-none focus-visible:ring-2 focus-visible:ring-[#f2503f] ${
                          active
                            ? "bg-[#111111] text-white dark:bg-white dark:text-[#111111]"
                            : "text-[#111111] hover:bg-black/5 dark:text-white/90 dark:hover:bg-white/10"
                        }`}
                      >
                        <Icon icon={item.icon} className="h-4 w-4 shrink-0" />
                        <span>{item.label}</span>
                      </Link>
                    );
                  })}
                </div>
              )}
            </div>
          </nav>
        </div>

        {/* Right: Merged Workspace + Credits Dropdown, Avatar Menu, Mobile Menu */}
        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          {isSignedIn ? (
            <>
              {/* Merged Workspace Selector + Credits Dropdown */}
              <div className="relative shrink-0">
                <button
                  ref={workspaceBtnRef}
                  type="button"
                  aria-haspopup="menu"
                  aria-expanded={openMenu === "workspace"}
                  aria-label={`Workspace ${activeWorkspaceName}${
                    planSummary
                      ? `, ${planSummary.remainingCredits} of ${planSummary.monthlyCreditsTotal} credits remaining`
                      : ""
                  }`}
                  onClick={() => toggleMenu("workspace")}
                  onKeyDown={handleTriggerKeyDown("workspace")}
                  className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-black/10 bg-white px-2 text-[11px] font-medium text-[#111111] transition hover:border-[#f2503f]/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#f2503f] dark:border-white/12 dark:bg-white/[0.08] dark:text-white dark:hover:border-[#f2503f]/60 sm:h-9 sm:gap-1.5 sm:px-3 sm:text-xs"
                >
                  <Icon
                    icon="solar:bolt-linear"
                    className="h-3.5 w-3.5 shrink-0 text-[#f2503f]"
                  />
                  <span className="max-w-[58px] truncate font-semibold sm:max-w-[82px] lg:max-w-[130px] xl:max-w-[165px]">
                    {activeWorkspaceName}
                  </span>
                  {planSummary && (
                    <>
                      <span
                        aria-hidden="true"
                        className="text-black/25 dark:text-white/30"
                      >
                        ·
                      </span>
                      <span className="font-mono-tech shrink-0 whitespace-nowrap text-[11px] text-[#6f6f6d] dark:text-white/75">
                        {planSummary.remainingCredits} cr
                      </span>
                    </>
                  )}
                  <Icon
                    icon="solar:alt-arrow-down-linear"
                    className={`h-3 w-3 shrink-0 text-[#6f6f6d] transition-transform dark:text-white/60 sm:h-3.5 sm:w-3.5 ${
                      openMenu === "workspace" ? "rotate-180" : ""
                    }`}
                  />
                </button>

                {openMenu === "workspace" && (
                  <div
                    ref={activeMenuRef}
                    role="menu"
                    aria-label="Workspaces and credits"
                    onKeyDown={handleMenuKeyDown}
                    className="absolute right-0 top-full z-50 mt-2 w-72 max-w-[calc(100vw-1.5rem)] rounded-2xl border border-black/10 bg-white p-2 shadow-xl dark:border-white/12 dark:bg-[#161618]"
                  >
                    <div className="px-2.5 pb-1.5 pt-1 text-[11px] font-semibold uppercase tracking-wider text-[#6f6f6d] dark:text-white/50">
                      Workspaces
                    </div>
                    <div className="space-y-1">
                      {workspaces.map((ws) => {
                        const isSelected = activeWorkspaceId === ws.id;
                        const creditsText =
                          ws.remainingCredits !== null &&
                          ws.monthlyCreditsTotal !== null
                            ? `${ws.remainingCredits} of ${ws.monthlyCreditsTotal} credits`
                            : "Loading credits...";
                        return (
                          <button
                            key={ws.id || "personal"}
                            type="button"
                            role="menuitemradio"
                            aria-checked={isSelected}
                            onClick={() => {
                              onSelectWorkspace(ws.id);
                              setOpenMenu(null);
                            }}
                            className={`flex w-full items-start justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition focus:outline-none focus-visible:ring-2 focus-visible:ring-[#f2503f] ${
                              isSelected
                                ? "bg-black/[0.06] dark:bg-white/[0.1]"
                                : "hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                            }`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="break-words text-sm font-semibold text-[#111111] dark:text-white">
                                  {ws.name}
                                </span>
                                <span className="font-mono-tech shrink-0 rounded-full bg-[#f2503f]/12 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-[#f2503f] dark:bg-[#f2503f]/20">
                                  {ws.planLabel}
                                </span>
                              </div>
                              <p className="font-mono-tech mt-0.5 text-xs text-[#6f6f6d] dark:text-white/65">
                                {creditsText}
                              </p>
                            </div>
                            <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center">
                              {isSelected && (
                                <Icon
                                  icon="solar:check-circle-bold"
                                  className="h-4 w-4 text-[#f2503f]"
                                />
                              )}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* Avatar Menu (Email, Plan Badge, Theme Toggle, Sign Out) */}
              <div className="relative shrink-0">
                <button
                  ref={avatarBtnRef}
                  type="button"
                  aria-haspopup="menu"
                  aria-expanded={openMenu === "avatar"}
                  aria-label="Account menu"
                  onClick={() => toggleMenu("avatar")}
                  onKeyDown={handleTriggerKeyDown("avatar")}
                  className="relative inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-black/10 bg-[#111111] text-xs font-bold text-white transition hover:ring-2 hover:ring-[#f2503f]/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#f2503f] dark:border-white/15 dark:bg-white dark:text-[#111111] sm:h-9 sm:w-9"
                >
                  <span>{avatarInitial}</span>
                  <span
                    aria-hidden="true"
                    className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-[#ececea] bg-[#2fe58a] dark:border-[#0e0e10]"
                  />
                </button>

                {openMenu === "avatar" && (
                  <div
                    ref={activeMenuRef}
                    role="menu"
                    aria-label="Account"
                    onKeyDown={handleMenuKeyDown}
                    className="absolute right-0 top-full z-50 mt-2 w-64 max-w-[calc(100vw-1.5rem)] rounded-2xl border border-black/10 bg-white p-2 shadow-xl dark:border-white/12 dark:bg-[#161618]"
                  >
                    <div className="rounded-xl bg-black/[0.03] px-3 py-2.5 dark:bg-white/[0.05]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-medium text-[#6f6f6d] dark:text-white/55">
                          Signed in as
                        </span>
                        {tierLabel && (
                          <span className="font-mono-tech shrink-0 rounded-full bg-[#f2503f] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white">
                            {tierLabel}
                          </span>
                        )}
                      </div>
                      <p className="mt-1 break-all text-xs font-semibold text-[#111111] dark:text-white">
                        {displayEmail || "ClipStack User"}
                      </p>
                    </div>

                    <div className="my-1.5 h-px bg-black/10 dark:bg-white/10" />

                    <button
                      type="button"
                      role="menuitem"
                      onClick={toggleTheme}
                      className="flex w-full items-center justify-between gap-2 whitespace-nowrap rounded-xl px-3 py-2 text-sm font-medium text-[#111111] transition hover:bg-black/5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#f2503f] dark:text-white/90 dark:hover:bg-white/10"
                    >
                      <span className="inline-flex items-center gap-2.5">
                        <Icon
                          icon={
                            isDark
                              ? "solar:sun-2-linear"
                              : "solar:moon-linear"
                          }
                          className="h-4 w-4 shrink-0 text-[#f2503f]"
                        />
                        <span>{isDark ? "Light mode" : "Dark mode"}</span>
                      </span>
                      <span
                        aria-hidden="true"
                        className={`inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors ${
                          isDark ? "bg-[#f2503f]" : "bg-black/15"
                        }`}
                      >
                        <span
                          className={`h-4 w-4 rounded-full bg-[#ffffff] shadow-sm transition-transform ${
                            isDark ? "translate-x-4" : "translate-x-0"
                          }`}
                        />
                      </span>
                    </button>

                    <div className="my-1.5 h-px bg-black/10 dark:bg-white/10" />

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setOpenMenu(null);
                        setFeedbackOpen(true);
                      }}
                      className="flex w-full items-center gap-2.5 whitespace-nowrap rounded-xl px-3 py-2 text-sm font-medium text-[#111111] transition hover:bg-black/5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#f2503f] dark:text-white/90 dark:hover:bg-white/10"
                    >
                      <Icon
                        icon="solar:chat-round-like-linear"
                        className="h-4 w-4 shrink-0 text-[#f2503f]"
                      />
                      <span>Give feedback</span>
                    </button>

                    <div className="my-1.5 h-px bg-black/10 dark:bg-white/10" />

                    <button
                      type="button"
                      role="menuitem"
                      onClick={handleSignOut}
                      className="flex w-full items-center gap-2.5 whitespace-nowrap rounded-xl px-3 py-2 text-sm font-medium text-red-600 transition hover:bg-red-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 dark:text-red-400 dark:hover:bg-red-500/15"
                    >
                      <Icon
                        icon="solar:logout-2-linear"
                        className="h-4 w-4 shrink-0"
                      />
                      <span>Sign out</span>
                    </button>
                  </div>
                )}
              </div>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={toggleTheme}
                aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-black/10 bg-white text-[#111111] transition hover:border-[#f2503f]/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#f2503f] dark:border-white/12 dark:bg-white/[0.08] dark:text-white"
              >
                <Icon
                  icon={isDark ? "solar:sun-2-linear" : "solar:moon-linear"}
                  className="h-4 w-4 text-[#f2503f]"
                />
              </button>
              <Link
                href="/login"
                className="inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-[#111111] px-4 text-xs font-medium text-white transition hover:bg-[#222222] dark:bg-white dark:text-[#111111] dark:hover:bg-white/90"
              >
                <Icon icon="solar:login-2-linear" className="h-3.5 w-3.5 shrink-0" />
                <span>Sign in</span>
              </Link>
            </>
          )}

          {/* Mobile Navigation Menu Button (< md) */}
          <div className="relative shrink-0 md:hidden">
            <button
              ref={mobileBtnRef}
              type="button"
              aria-haspopup="menu"
              aria-expanded={openMenu === "mobile"}
              aria-label="Navigation menu"
              onClick={() => toggleMenu("mobile")}
              onKeyDown={handleTriggerKeyDown("mobile")}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-black/10 bg-white text-[#111111] transition hover:border-[#f2503f]/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#f2503f] dark:border-white/12 dark:bg-white/[0.08] dark:text-white sm:h-9 sm:w-9"
            >
              <Icon
                icon={
                  openMenu === "mobile"
                    ? "solar:close-circle-linear"
                    : "solar:hamburger-menu-linear"
                }
                className="h-5 w-5"
              />
            </button>

            {openMenu === "mobile" && (
              <div
                ref={activeMenuRef}
                role="menu"
                aria-label="Mobile navigation"
                onKeyDown={handleMenuKeyDown}
                className="absolute right-0 top-full z-50 mt-2 w-56 max-w-[calc(100vw-1.5rem)] rounded-2xl border border-black/10 bg-white p-1.5 shadow-xl dark:border-white/12 dark:bg-[#161618]"
              >
                {allNavItems.map((item, idx) => {
                  const active = isNavItemActive(pathname, item.href);
                  const showDividerBefore = idx === PRIMARY_NAV_ITEMS.length;
                  return (
                    <div key={item.href}>
                      {showDividerBefore && (
                        <div className="my-1 h-px bg-black/10 dark:bg-white/10" />
                      )}
                      <Link
                        href={item.href}
                        role="menuitem"
                        onClick={() => setOpenMenu(null)}
                        className={`flex items-center gap-2.5 whitespace-nowrap rounded-xl px-3 py-2 text-sm font-medium transition focus:outline-none focus-visible:ring-2 focus-visible:ring-[#f2503f] ${
                          active
                            ? "bg-[#111111] text-white dark:bg-white dark:text-[#111111]"
                            : "text-[#111111] hover:bg-black/5 dark:text-white/90 dark:hover:bg-white/10"
                        }`}
                      >
                        <Icon icon={item.icon} className="h-4 w-4 shrink-0" />
                        <span>{item.label}</span>
                      </Link>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </header>
    {isSignedIn && (
      <FeedbackModal
        open={feedbackOpen}
        mode="general_feedback"
        sourcePage={pathname}
        onClose={() => setFeedbackOpen(false)}
      />
    )}
    </>
  );
}

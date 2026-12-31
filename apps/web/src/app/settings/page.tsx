"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@iconify/react";
import {
  type AspectRatio,
  type BrandCaptionStyle,
  type BrandKit,
  CAPTION_PRESETS,
  DEFAULT_BRAND_KIT,
  getResolutionDimensions,
  type LogoOverlayPosition,
  type PlanTier,
  type TeamRole,
} from "@clipstack/shared";
import { StudioNav } from "@/components/StudioNav";
import { useAuth } from "@/components/AuthProvider";
import {
  buildBrandKitSavePayload,
  canSaveBrandKitSettings,
  CAPTION_FONT_OPTIONS,
  hasUnsavedBrandKitChanges,
  resetBrandKitToDefaults,
} from "@/lib/settings-form";
import {
  computePreviewCaptionStyle,
  getCaptionFontFamily,
} from "@/lib/studio-player";

const SAMPLE_WORDS = [
  "Turn",
  "one",
  "raw",
  "video",
  "into",
  "clips",
  "that",
  "stop",
];

const ASPECT_OPTIONS: AspectRatio[] = ["9:16", "1:1", "16:9"];

function SampleVideoBackdrop({ aspect }: { aspect: AspectRatio }) {
  // Subtle studio speaker silhouette (no external URL dependency) so captions
  // and logos are always previewed over realistic video contrast & framing.
  return (
    <svg
      viewBox={
        aspect === "9:16"
          ? "0 0 360 640"
          : aspect === "1:1"
            ? "0 0 400 400"
            : "0 0 640 360"
      }
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 h-full w-full"
    >
      <defs>
        <radialGradient id="bkKeyLight" cx="68%" cy="22%" r="65%">
          <stop offset="0%" stopColor="#f2503f" stopOpacity="0.28" />
          <stop offset="48%" stopColor="#352522" stopOpacity="0.4" />
          <stop offset="100%" stopColor="#0e0e11" stopOpacity="1" />
        </radialGradient>
        <radialGradient id="bkRimLight" cx="18%" cy="18%" r="55%">
          <stop offset="0%" stopColor="#6ea8fe" stopOpacity="0.22" />
          <stop offset="100%" stopColor="#0e0e11" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="bkVignette" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#000000" stopOpacity="0.25" />
          <stop offset="55%" stopColor="#000000" stopOpacity="0.05" />
          <stop offset="100%" stopColor="#000000" stopOpacity="0.65" />
        </linearGradient>
      </defs>

      <rect width="100%" height="100%" fill="#111115" />
      <rect width="100%" height="100%" fill="url(#bkKeyLight)" />
      <rect width="100%" height="100%" fill="url(#bkRimLight)" />

      {/* Soft studio wall acoustic slats */}
      <g opacity="0.16" stroke="#ffffff" strokeWidth="1">
        <line x1="8%" y1="0%" x2="8%" y2="100%" />
        <line x1="14%" y1="0%" x2="14%" y2="100%" />
        <line x1="20%" y1="0%" x2="20%" y2="100%" />
        <line x1="80%" y1="0%" x2="80%" y2="100%" />
        <line x1="86%" y1="0%" x2="86%" y2="100%" />
        <line x1="92%" y1="0%" x2="92%" y2="100%" />
      </g>

      {/* Studio practical light bar */}
      <rect
        x="16%"
        y="12%"
        width="16%"
        height="1.2%"
        rx="3"
        fill="#ffd1bd"
        opacity="0.35"
      />
      <rect
        x="68%"
        y="18%"
        width="18%"
        height="1.2%"
        rx="3"
        fill="#c8f542"
        opacity="0.22"
      />

      {/* Speaker silhouette centered slightly above caption zone */}
      <g
        transform={
          aspect === "9:16"
            ? "translate(180, 295) scale(1.02)"
            : aspect === "1:1"
              ? "translate(200, 180) scale(0.76)"
              : "translate(320, 162) scale(0.68)"
        }
      >
        {/* Shoulders / torso */}
        <path
          d="M-128,260 C-122,120 -82,78 -36,68 L36,68 C82,78 122,120 128,260 Z"
          fill="#1b1b22"
        />
        <path
          d="M-40,68 L0,108 L40,68"
          fill="none"
          stroke="#2d2d37"
          strokeWidth="3"
        />
        {/* Neck */}
        <rect x="-24" y="28" width="48" height="48" rx="14" fill="#23232b" />
        {/* Head */}
        <ellipse cx="0" cy="-28" rx="56" ry="68" fill="#282832" />
        {/* Subtle rim highlight on head */}
        <path
          d="M36,-78 C54,-58 58,-22 46,12"
          fill="none"
          stroke="#ff9e8a"
          strokeOpacity="0.32"
          strokeWidth="4"
          strokeLinecap="round"
        />
        {/* Podcast mic boom arm + mic */}
        <path
          d="M-145,175 L-42,102"
          stroke="#0a0a0d"
          strokeWidth="8"
          strokeLinecap="round"
        />
        <rect
          x="-46"
          y="74"
          width="28"
          height="52"
          rx="14"
          transform="rotate(-24 -32 100)"
          fill="#121216"
          stroke="#3e3e49"
          strokeWidth="2"
        />
      </g>

      <rect width="100%" height="100%" fill="url(#bkVignette)" />
    </svg>
  );
}

export default function SettingsPage() {
  const { activeWorkspaceId, setActiveWorkspaceId, teamPlanSummary } =
    useAuth();
  const [kit, setKit] = useState<BrandKit>(DEFAULT_BRAND_KIT);
  const [savedKit, setSavedKit] = useState<BrandKit | null>(null);
  const [scope, setScope] = useState<"personal" | "team">(() =>
    activeWorkspaceId ? "team" : "personal",
  );
  const [hasTeam, setHasTeam] = useState(false);
  const [teamName, setTeamName] = useState<string | null>(null);
  const [teamRole, setTeamRole] = useState<TeamRole>("owner");
  const [planTier, setPlanTier] = useState<PlanTier>("free");
  const [locked, setLocked] = useState(false);
  const [canEdit, setCanEdit] = useState(true);
  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  const [savedLogoUrl, setSavedLogoUrl] = useState<string | null>(null);
  const [uploadingLogo, setUploadingLogo] = useState(false);
  const [previewAspect, setPreviewAspect] = useState<AspectRatio>("9:16");

  const previewRef = useRef<HTMLDivElement | null>(null);
  const [previewSize, setPreviewSize] = useState<{ w: number; h: number }>({
    w: 290,
    h: 515,
  });

  const [newPresetLabel, setNewPresetLabel] = useState("");
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedBanner, setSavedBanner] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const isDirty = useMemo(
    () => loaded && hasUnsavedBrandKitChanges(kit, savedKit),
    [kit, loaded, savedKit],
  );
  const readOnly = locked || !canEdit;
  const isTeamViewer = scope === "team" && hasTeam && teamRole === "viewer";

  useEffect(() => {
    const el = previewRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setPreviewSize({ w: rect.width, h: rect.height });
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [loaded, previewAspect]);

  // Warn before refreshing or closing the tab with unsaved changes
  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [isDirty]);

  const loadBrandKit = useCallback(async (requestedScope: "personal" | "team") => {
    setLoading(true);
    setLoaded(false);
    setLoadError(null);
    setSavedBanner(false);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/brand-kit?scope=${requestedScope}`, {
        cache: "no-store",
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setLoadError(err.error || "Failed to load brand kit settings.");
        return;
      }
      const data = (await res.json()) as {
        brandKit?: BrandKit;
        logoUrl?: string | null;
        planTier?: PlanTier;
        locked?: boolean;
        canEdit?: boolean;
        teamRole?: TeamRole;
        scope?: "personal" | "team";
        team?: { id: string; name: string; role?: TeamRole } | null;
      };
      if (!data.brandKit) {
        setLoadError("Brand kit settings could not be loaded.");
        return;
      }
      const hydrated: BrandKit = {
        ...DEFAULT_BRAND_KIT,
        ...data.brandKit,
        logoPosition: data.brandKit.logoPosition ?? "top_right",
        logoScale: data.brandKit.logoScale ?? 0.14,
        logoOpacity: data.brandKit.logoOpacity ?? 0.9,
        voiceSamples: data.brandKit.voiceSamples ?? [],
        customStyles: data.brandKit.customStyles ?? [],
      };
      setKit(hydrated);
      setSavedKit(hydrated);
      setLogoUrl(data.logoUrl ?? null);
      setSavedLogoUrl(data.logoUrl ?? null);
      if (data.planTier) setPlanTier(data.planTier);
      const isLocked = Boolean(data.locked);
      setLocked(isLocked);
      const role = data.teamRole ?? data.team?.role ?? "owner";
      setTeamRole(role);
      setCanEdit(
        typeof data.canEdit === "boolean"
          ? data.canEdit
          : !isLocked && (data.scope !== "team" || role !== "viewer"),
      );
      setHasTeam(Boolean(data.team));
      setTeamName(data.team?.name ?? null);
      if (data.scope) setScope(data.scope);
      setLoaded(true);
    } catch (err) {
      setLoadError(
        err instanceof Error ? err.message : "Failed to load brand kit settings.",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const targetScope: "personal" | "team" = activeWorkspaceId
      ? "team"
      : "personal";
    setScope(targetScope);
    void loadBrandKit(targetScope);
  }, [activeWorkspaceId, loadBrandKit]);

  const handleScopeSwitch = (nextScope: "personal" | "team") => {
    if (nextScope === scope) return;
    if (
      isDirty &&
      !window.confirm(
        "You have unsaved Brand Kit changes. Switch workspace without saving?",
      )
    ) {
      return;
    }
    setActiveWorkspaceId(
      nextScope === "team" ? (teamPlanSummary?.team?.id ?? "") : "",
    );
    void loadBrandKit(nextScope);
  };

  const canSave = canSaveBrandKitSettings({
    loading,
    loaded,
    locked,
    saving,
    canEdit,
  });

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSave) return;
    setSaving(true);
    setSavedBanner(false);
    setErrorMsg(null);

    try {
      const res = await fetch(`/api/brand-kit?scope=${scope}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildBrandKitSavePayload(kit)),
      });

      const data = (await res.json()) as {
        brandKit?: BrandKit;
        logoUrl?: string | null;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || "Failed to update brand kit");
      }
      if (data.brandKit) {
        const next: BrandKit = {
          ...DEFAULT_BRAND_KIT,
          ...data.brandKit,
          logoPosition: data.brandKit.logoPosition ?? "top_right",
          logoScale: data.brandKit.logoScale ?? 0.14,
          logoOpacity: data.brandKit.logoOpacity ?? 0.9,
          customStyles: data.brandKit.customStyles ?? [],
        };
        setKit(next);
        setSavedKit(next);
      }
      if (data.logoUrl !== undefined) {
        setLogoUrl(data.logoUrl);
        setSavedLogoUrl(data.logoUrl);
      }
      setSavedBanner(true);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Save failed");
    } finally {
      setSaving(false);
    }
  };

  const handleResetToDefault = () => {
    if (readOnly) return;
    const confirmed = window.confirm(
      "Reset caption font, size, colors, caption height, words per line, and logo position/size/opacity back to defaults? Your uploaded logo and saved presets stay until removed. Save to apply.",
    );
    if (!confirmed) return;
    setKit((prev) => resetBrandKitToDefaults(prev));
    setSavedBanner(false);
  };

  const handleDiscardChanges = () => {
    if (!savedKit) return;
    setKit(savedKit);
    setLogoUrl(savedLogoUrl);
    setSavedBanner(false);
    setErrorMsg(null);
  };

  const handleLogoUpload = async (file: File | undefined) => {
    if (!file || readOnly) return;
    setUploadingLogo(true);
    setErrorMsg(null);
    setSavedBanner(false);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch(`/api/brand-kit/logo?scope=${scope}`, {
        method: "POST",
        body: fd,
      });
      const data = (await res.json()) as {
        logoR2Key?: string;
        logoUrl?: string;
        error?: string;
      };
      if (!res.ok || !data.logoR2Key) {
        throw new Error(data.error || "Logo upload failed");
      }
      setKit((prev) => ({
        ...prev,
        logoR2Key: data.logoR2Key!,
        logoPosition: prev.logoPosition ?? "top_right",
        logoScale: prev.logoScale ?? 0.14,
        logoOpacity: prev.logoOpacity ?? 0.9,
      }));
      setLogoUrl(data.logoUrl ?? null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Logo upload failed");
    } finally {
      setUploadingLogo(false);
    }
  };

  const handleAddCustomStyle = () => {
    const label = newPresetLabel.trim();
    if (!label || readOnly) return;
    const slugBase =
      label
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_|_$/g, "")
        .slice(0, 32) || "brand_style";
    const id = `brand_${slugBase}_${Date.now().toString().slice(-4)}`;
    const nextStyle: BrandCaptionStyle = {
      id,
      label,
      fontName: kit.fontName,
      fontSize: kit.fontSize,
      primaryHex: kit.primaryHex,
      secondaryHex: kit.secondaryHex,
      outlineHex: kit.outlineHex,
      borderStyle: 1,
    };
    setKit((prev) => ({
      ...prev,
      customStyles: [...(prev.customStyles ?? []), nextStyle].slice(0, 12),
    }));
    setSavedBanner(false);
    setNewPresetLabel("");
  };

  const handleRemoveCustomStyle = (id: string) => {
    if (readOnly) return;
    setKit((prev) => ({
      ...prev,
      customStyles: (prev.customStyles ?? []).filter((s) => s.id !== id),
    }));
    setSavedBanner(false);
  };

  // Match FFmpeg/libass output math for the selected aspect ratio (1080p reference)
  const dims = getResolutionDimensions(previewAspect, "1080p");
  const basePreset = CAPTION_PRESETS.karaoke_lime;
  const previewCaptionStyle = computePreviewCaptionStyle({
    borderStyle: basePreset.borderStyle,
    outlineHex: kit.outlineHex,
    outlineWidth: basePreset.outlineWidth,
    shadowDepth: basePreset.shadowDepth,
    brandKit: kit,
    aspect: previewAspect,
    stageHeightPx: previewSize.h,
    allowFullScale: true,
  });

  // Match FFmpeg logo overlay math (`apps/worker/src/processors/render.ts`)
  const logoWidthPx = Math.max(48, Math.round(dims.width * (kit.logoScale ?? 0.14)));
  const logoWidthPct = (logoWidthPx / dims.width) * 100;
  const logoMarginPx = Math.max(24, Math.round(dims.width * 0.04));
  const logoOffsetXPct = (logoMarginPx / dims.width) * 100;
  const logoOffsetYPct = (logoMarginPx / dims.height) * 100;
  const captionMarginXPct = (72 / dims.width) * 100;

  const lineWords = SAMPLE_WORDS.slice(
    0,
    Math.max(1, Math.min(SAMPLE_WORDS.length, kit.wordsPerLine || 4)),
  );
  const activeCount = lineWords.length <= 2 ? 1 : 2;
  const logoPos = kit.logoPosition ?? "top_right";

  // Intercept in-app nav link clicks when unsaved changes exist
  const handleNavClickCapture = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!isDirty) return;
    const target = e.target as HTMLElement | null;
    const link = target?.closest("a[href]") as HTMLAnchorElement | null;
    if (!link) return;
    const href = link.getAttribute("href");
    if (!href || href === "/settings") return;
    if (
      !window.confirm(
        "You have unsaved Brand Kit changes. Leave this page without saving?",
      )
    ) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  return (
    <div
      onClickCapture={handleNavClickCapture}
      className="relative min-h-screen bg-surface-page text-text-main"
    >
      <div className="relative z-10 flex min-h-screen flex-col">
        <StudioNav />

        <main className="mx-auto w-full max-w-[1320px] flex-1 px-4 py-8 sm:px-6 lg:px-8">
          <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
            <div className="min-w-0">
              <span className="font-script text-[18px] text-[#f2503f]">
                ( brand kit )
              </span>
              <div className="mt-0.5 flex flex-wrap items-center gap-3">
                <h1 className="text-3xl font-medium tracking-[-0.03em] text-text-main sm:text-4xl">
                  Brand Kit
                </h1>
                {isDirty && (
                  <span className="rounded-full border border-amber-500/30 bg-amber-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-amber-900 dark:text-amber-200">
                    Unsaved changes
                  </span>
                )}
              </div>
              <p className="mt-1 text-sm text-text-muted">
                Save your brand logo, caption font, colors, and reusable presets
                applied during MP4 export.
              </p>
            </div>

            {hasTeam && (
              <div className="flex items-center gap-1 rounded-full border border-surface-border bg-surface-card p-1">
                <button
                  type="button"
                  onClick={() => handleScopeSwitch("team")}
                  className={`rounded-full px-3.5 py-1 text-xs font-medium transition ${
                    scope === "team"
                      ? "bg-[#111111] text-white dark:bg-white dark:text-[#111111]"
                      : "text-text-muted hover:text-text-main"
                  }`}
                >
                  Team ({teamName})
                </button>
                <button
                  type="button"
                  onClick={() => handleScopeSwitch("personal")}
                  className={`rounded-full px-3.5 py-1 text-xs font-medium transition ${
                    scope === "personal"
                      ? "bg-[#111111] text-white dark:bg-white dark:text-[#111111]"
                      : "text-text-muted hover:text-text-main"
                  }`}
                >
                  Personal
                </button>
              </div>
            )}
          </div>

          {locked && !loading && (
            <div className="mb-6 flex items-center gap-3 rounded-2xl border border-[#f2503f]/30 bg-surface-card px-5 py-4 text-sm text-text-main">
              <Icon
                icon="solar:lock-keyhole-linear"
                className="h-5 w-5 shrink-0 text-[#f2503f]"
              />
              <span>
                Custom Brand Kits (logo overlay, custom typography, saved caption
                presets) are unlocked on <strong>Starter</strong> and{" "}
                <strong>Pro</strong> plans (current plan: {planTier.toUpperCase()}).
              </span>
            </div>
          )}

          {!locked && isTeamViewer && !loading && (
            <div className="mb-6 flex items-center gap-3 rounded-2xl border border-amber-500/30 bg-amber-50 px-5 py-4 text-sm text-amber-950 dark:bg-amber-950/40 dark:text-amber-100">
              <Icon
                icon="solar:eye-linear"
                className="h-5 w-5 shrink-0 text-amber-600 dark:text-amber-300"
              />
              <span>
                Only team <strong>owners</strong> and <strong>editors</strong> can
                edit the team Brand Kit. You have viewer access (switch to{" "}
                <strong>Personal</strong> to edit your own).
              </span>
            </div>
          )}

          {loading ? (
            <div className="glass-card-subtle h-96 animate-pulse rounded-[28px]" />
          ) : !loaded ? (
            <div className="glass-card flex flex-wrap items-center justify-between gap-4 rounded-[28px] p-6">
              <div>
                <p className="text-sm font-semibold text-text-main">
                  Couldn&apos;t load your Brand Kit settings
                </p>
                <p className="mt-1 text-xs text-text-muted">
                  {loadError ||
                    "Please retry loading your existing settings before making changes."}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void loadBrandKit(scope)}
                className="btn-dark rounded-full px-5 py-2 text-xs font-medium"
              >
                Retry
              </button>
            </div>
          ) : (
            <form onSubmit={handleSave} className="grid gap-8 lg:grid-cols-12">
              {/* Form Controls */}
              <div className="glass-card space-y-6 rounded-[28px] p-5 sm:p-8 lg:col-span-7">
                <div className="grid gap-5 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="bk-font"
                      className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-text-muted"
                    >
                      Caption Font
                    </label>
                    <select
                      id="bk-font"
                      disabled={readOnly}
                      value={kit.fontName}
                      onChange={(e) => {
                        setKit({ ...kit, fontName: e.target.value });
                        setSavedBanner(false);
                      }}
                      style={{ fontFamily: getCaptionFontFamily(kit.fontName) }}
                      className="mt-2 w-full rounded-xl border border-surface-border bg-surface-raised px-3.5 py-2.5 text-sm text-text-main focus:border-[#f2503f] focus:bg-surface-card focus:outline-none disabled:opacity-60"
                    >
                      {CAPTION_FONT_OPTIONS.map((f) => (
                        <option
                          key={f}
                          value={f}
                          style={{ fontFamily: getCaptionFontFamily(f) }}
                        >
                          {f}
                        </option>
                      ))}
                      {!CAPTION_FONT_OPTIONS.includes(
                        kit.fontName as (typeof CAPTION_FONT_OPTIONS)[number],
                      ) && (
                        <option value={kit.fontName}>{kit.fontName}</option>
                      )}
                    </select>
                  </div>

                  <div>
                    <label
                      htmlFor="bk-size"
                      className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-text-muted"
                    >
                      Font Size ({kit.fontSize}px)
                    </label>
                    <input
                      id="bk-size"
                      type="range"
                      disabled={readOnly}
                      min={36}
                      max={96}
                      value={kit.fontSize}
                      onChange={(e) => {
                        setKit({
                          ...kit,
                          fontSize: Number.parseInt(e.target.value, 10),
                        });
                        setSavedBanner(false);
                      }}
                      className="mt-4 w-full accent-[#f2503f]"
                    />
                  </div>
                </div>

                <div className="grid gap-4 sm:grid-cols-3">
                  <div>
                    <label
                      htmlFor="bk-primary"
                      className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-text-muted"
                    >
                      Active Highlight
                    </label>
                    <div className="mt-2 flex items-center gap-2 rounded-xl border border-surface-border bg-surface-raised px-3 py-2">
                      <input
                        id="bk-primary"
                        type="color"
                        disabled={readOnly}
                        value={kit.primaryHex}
                        onChange={(e) => {
                          setKit({
                            ...kit,
                            primaryHex: e.target.value.toUpperCase(),
                          });
                          setSavedBanner(false);
                        }}
                        className="h-7 w-7 cursor-pointer rounded border-0 bg-transparent"
                      />
                      <span className="font-mono-tech text-xs font-medium text-text-main">
                        {kit.primaryHex}
                      </span>
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="bk-secondary"
                      className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-text-muted"
                    >
                      Upcoming Text
                    </label>
                    <div className="mt-2 flex items-center gap-2 rounded-xl border border-surface-border bg-surface-raised px-3 py-2">
                      <input
                        id="bk-secondary"
                        type="color"
                        disabled={readOnly}
                        value={kit.secondaryHex}
                        onChange={(e) => {
                          setKit({
                            ...kit,
                            secondaryHex: e.target.value.toUpperCase(),
                          });
                          setSavedBanner(false);
                        }}
                        className="h-7 w-7 cursor-pointer rounded border-0 bg-transparent"
                      />
                      <span className="font-mono-tech text-xs font-medium text-text-main">
                        {kit.secondaryHex}
                      </span>
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="bk-outline"
                      className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-text-muted"
                    >
                      Outline Color
                    </label>
                    <div className="mt-2 flex items-center gap-2 rounded-xl border border-surface-border bg-surface-raised px-3 py-2">
                      <input
                        id="bk-outline"
                        type="color"
                        disabled={readOnly}
                        value={kit.outlineHex}
                        onChange={(e) => {
                          setKit({
                            ...kit,
                            outlineHex: e.target.value.toUpperCase(),
                          });
                          setSavedBanner(false);
                        }}
                        className="h-7 w-7 cursor-pointer rounded border-0 bg-transparent"
                      />
                      <span className="font-mono-tech text-xs font-medium text-text-main">
                        {kit.outlineHex}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="grid gap-5 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="bk-height"
                      className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-text-muted"
                    >
                      Caption height ({kit.marginV}px from bottom)
                    </label>
                    <input
                      id="bk-height"
                      type="range"
                      disabled={readOnly}
                      min={120}
                      max={620}
                      step={10}
                      value={kit.marginV}
                      onChange={(e) => {
                        setKit({
                          ...kit,
                          marginV: Number.parseInt(e.target.value, 10),
                        });
                        setSavedBanner(false);
                      }}
                      className="mt-3 w-full accent-[#f2503f]"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="bk-words"
                      className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-text-muted"
                    >
                      Words Per Line ({kit.wordsPerLine})
                    </label>
                    <input
                      id="bk-words"
                      type="range"
                      disabled={readOnly}
                      min={2}
                      max={8}
                      value={kit.wordsPerLine}
                      onChange={(e) => {
                        setKit({
                          ...kit,
                          wordsPerLine: Number.parseInt(e.target.value, 10),
                        });
                        setSavedBanner(false);
                      }}
                      className="mt-3 w-full accent-[#f2503f]"
                    />
                  </div>
                </div>

                {/* Brand Logo Upload & Overlay Controls */}
                <div className="rounded-2xl border border-surface-border bg-surface-raised/80 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-3">
                      {logoUrl && (
                        <div className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-surface-border bg-[#111115] p-1">
                          <img
                            src={logoUrl}
                            alt="Uploaded brand logo"
                            className="h-full w-full object-contain"
                          />
                        </div>
                      )}
                      <div>
                        <p className="font-mono-tech text-[10px] font-bold uppercase tracking-wider text-text-main">
                          Brand Logo Overlay
                        </p>
                        <p className="text-xs text-text-muted">
                          PNG, WebP, or JPG up to 2 MB. Shown on preview &amp;
                          exported clips.
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <label
                        className={`rounded-full border border-surface-border bg-surface-card px-3.5 py-1.5 text-xs font-medium text-text-main transition ${
                          readOnly || uploadingLogo
                            ? "cursor-not-allowed opacity-55"
                            : "cursor-pointer hover:border-[#f2503f]"
                        }`}
                      >
                        <input
                          type="file"
                          disabled={readOnly || uploadingLogo}
                          accept="image/png,image/webp,image/jpeg"
                          className="hidden"
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            e.target.value = "";
                            void handleLogoUpload(f);
                          }}
                        />
                        {uploadingLogo
                          ? "Uploading..."
                          : kit.logoR2Key
                            ? "Replace Logo"
                            : "Upload Logo"}
                      </label>
                      {kit.logoR2Key && (
                        <button
                          type="button"
                          disabled={readOnly}
                          onClick={() => {
                            setKit({ ...kit, logoR2Key: null });
                            setLogoUrl(null);
                            setSavedBanner(false);
                          }}
                          className="rounded-full border border-red-200 bg-surface-card px-3 py-1.5 text-xs text-red-600 transition hover:bg-red-50 disabled:opacity-50 dark:border-red-500/40 dark:text-red-300 dark:hover:bg-red-950/40"
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  </div>

                  {kit.logoR2Key && (
                    <div className="mt-4 grid gap-4 sm:grid-cols-3">
                      <div>
                        <label
                          htmlFor="bk-logo-pos"
                          className="text-[11px] font-medium text-text-muted"
                        >
                          Position
                        </label>
                        <select
                          id="bk-logo-pos"
                          disabled={readOnly}
                          value={logoPos}
                          onChange={(e) => {
                            setKit({
                              ...kit,
                              logoPosition: e.target.value as LogoOverlayPosition,
                            });
                            setSavedBanner(false);
                          }}
                          className="mt-1 w-full rounded-lg border border-surface-border bg-surface-card px-2.5 py-1.5 text-xs text-text-main disabled:opacity-60"
                        >
                          <option value="top_left">Top Left</option>
                          <option value="top_right">Top Right</option>
                          <option value="bottom_left">Bottom Left</option>
                          <option value="bottom_right">Bottom Right</option>
                        </select>
                      </div>
                      <div>
                        <label
                          htmlFor="bk-logo-scale"
                          className="text-[11px] font-medium text-text-muted"
                        >
                          Size ({Math.round((kit.logoScale ?? 0.14) * 100)}%)
                        </label>
                        <input
                          id="bk-logo-scale"
                          type="range"
                          disabled={readOnly}
                          min={0.06}
                          max={0.28}
                          step={0.01}
                          value={kit.logoScale ?? 0.14}
                          onChange={(e) => {
                            setKit({
                              ...kit,
                              logoScale: Number.parseFloat(e.target.value),
                            });
                            setSavedBanner(false);
                          }}
                          className="mt-2 w-full accent-[#f2503f]"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="bk-logo-opacity"
                          className="text-[11px] font-medium text-text-muted"
                        >
                          Opacity ({Math.round((kit.logoOpacity ?? 0.9) * 100)}%)
                        </label>
                        <input
                          id="bk-logo-opacity"
                          type="range"
                          disabled={readOnly}
                          min={0.2}
                          max={1}
                          step={0.05}
                          value={kit.logoOpacity ?? 0.9}
                          onChange={(e) => {
                            setKit({
                              ...kit,
                              logoOpacity: Number.parseFloat(e.target.value),
                            });
                            setSavedBanner(false);
                          }}
                          className="mt-2 w-full accent-[#f2503f]"
                        />
                      </div>
                    </div>
                  )}
                </div>

                {/* Saved Caption Style Presets */}
                <div className="rounded-2xl border border-surface-border bg-surface-raised/80 p-4">
                  <p className="font-mono-tech text-[10px] font-bold uppercase tracking-wider text-text-main">
                    Saved Caption Style Presets
                  </p>
                  <p className="mt-0.5 text-xs text-text-muted">
                    Snapshot your current font &amp; colors as a named preset to
                    apply inside any clip.
                  </p>
                  <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                    <input
                      type="text"
                      disabled={readOnly}
                      value={newPresetLabel}
                      onChange={(e) => setNewPresetLabel(e.target.value)}
                      placeholder="Preset name (e.g. Coral Punch)"
                      className="flex-1 rounded-xl border border-surface-border bg-surface-card px-3 py-2 text-xs text-text-main placeholder:text-text-muted/70 disabled:opacity-60"
                    />
                    <button
                      type="button"
                      disabled={readOnly || !newPresetLabel.trim()}
                      onClick={handleAddCustomStyle}
                      className="rounded-full border border-surface-border bg-surface-card px-4 py-2 text-xs font-medium text-text-main transition hover:border-text-main disabled:opacity-45"
                    >
                      + Add Preset
                    </button>
                  </div>

                  {(kit.customStyles ?? []).length > 0 && (
                    <div className="mt-3 space-y-2">
                      {(kit.customStyles ?? []).map((st) => (
                        <div
                          key={st.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-surface-border bg-surface-card px-3 py-2 text-xs"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className="h-3.5 w-3.5 shrink-0 rounded-full border border-surface-border"
                              style={{ backgroundColor: st.primaryHex }}
                            />
                            <span className="truncate font-semibold text-text-main">
                              {st.label}
                            </span>
                            <span className="font-mono-tech text-[10px] text-text-muted">
                              {st.fontName} {st.fontSize}px
                            </span>
                          </div>
                          <button
                            type="button"
                            disabled={readOnly}
                            onClick={() => handleRemoveCustomStyle(st.id)}
                            className="text-[#f2503f] hover:underline disabled:opacity-50"
                          >
                            Remove
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {errorMsg && (
                  <p className="text-sm text-red-600 dark:text-red-300">
                    {errorMsg}
                  </p>
                )}
                {savedBanner && (
                  <div className="flex items-center gap-2 rounded-xl border border-surface-border bg-surface-raised px-4 py-2.5 text-xs font-medium text-text-main">
                    <Icon
                      icon="solar:check-circle-bold"
                      className="h-4 w-4 text-[#f2503f]"
                    />
                    Brand Kit saved. New exports will use these settings.
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={readOnly || saving}
                      onClick={handleResetToDefault}
                      className="rounded-full border border-surface-border bg-surface-card px-4 py-2 text-xs font-medium text-text-muted transition hover:border-text-main hover:text-text-main disabled:opacity-50"
                    >
                      Reset to default
                    </button>
                    {isDirty && (
                      <button
                        type="button"
                        disabled={saving}
                        onClick={handleDiscardChanges}
                        className="rounded-full px-3 py-2 text-xs font-medium text-text-muted hover:text-text-main disabled:opacity-50"
                      >
                        Discard changes
                      </button>
                    )}
                  </div>

                  <button
                    type="submit"
                    disabled={!canSave}
                    className="btn-dark inline-flex items-center gap-2 rounded-full px-6 py-2.5 text-sm font-medium disabled:opacity-50"
                  >
                    <Icon icon="solar:diskette-linear" className="h-4 w-4" />
                    {saving ? "Saving..." : "Save Brand Kit"}
                  </button>
                </div>
              </div>

              {/* Live Caption & Logo Preview Card */}
              <div className="lg:col-span-5">
                <div className="glass-card rounded-[28px] p-5 sm:p-6 lg:sticky lg:top-24">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono-tech text-[10px] font-bold uppercase tracking-wider text-text-muted">
                      Live Export Preview
                    </span>
                    <div className="flex items-center gap-1 rounded-full border border-surface-border bg-surface-raised p-0.5">
                      {ASPECT_OPTIONS.map((ar) => (
                        <button
                          key={ar}
                          type="button"
                          onClick={() => setPreviewAspect(ar)}
                          className={`font-mono-tech rounded-full px-2.5 py-1 text-[10px] font-bold transition ${
                            previewAspect === ar
                              ? "bg-[#111111] text-white dark:bg-white dark:text-[#111111]"
                              : "text-text-muted hover:text-text-main"
                          }`}
                        >
                          {ar}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="mt-5 flex justify-center">
                    <div
                      ref={previewRef}
                      className={`relative w-full overflow-hidden rounded-[22px] border border-white/15 bg-[#0e0e11] shadow-2xl ${
                        previewAspect === "9:16"
                          ? "aspect-[9/16] max-w-[290px]"
                          : previewAspect === "1:1"
                            ? "aspect-square max-w-[360px]"
                            : "aspect-video max-w-full"
                      }`}
                    >
                      <SampleVideoBackdrop aspect={previewAspect} />

                      {logoUrl && (
                        <img
                          src={logoUrl}
                          alt="Brand logo preview"
                          style={{
                            width: `${logoWidthPct.toFixed(2)}%`,
                            opacity: kit.logoOpacity ?? 0.9,
                            ...(logoPos.startsWith("top")
                              ? { top: `${logoOffsetYPct.toFixed(2)}%` }
                              : { bottom: `${logoOffsetYPct.toFixed(2)}%` }),
                            ...(logoPos.endsWith("left")
                              ? { left: `${logoOffsetXPct.toFixed(2)}%` }
                              : { right: `${logoOffsetXPct.toFixed(2)}%` }),
                          }}
                          className="pointer-events-none absolute object-contain"
                        />
                      )}

                      <div className="pointer-events-none absolute inset-x-3 top-3 flex justify-between text-[9px] font-medium uppercase tracking-wider text-white/45">
                        <span>
                          {previewAspect === "9:16"
                            ? "Reels / Shorts"
                            : previewAspect === "1:1"
                              ? "Square Feed"
                              : "Landscape"}
                        </span>
                        <span>
                          {dims.width}×{dims.height}
                        </span>
                      </div>

                      <div
                        className="pointer-events-none absolute text-center font-bold leading-[1.08]"
                        style={{
                          left: `${captionMarginXPct.toFixed(2)}%`,
                          right: `${captionMarginXPct.toFixed(2)}%`,
                          bottom: `${previewCaptionStyle.bottomPct.toFixed(2)}%`,
                          fontFamily: previewCaptionStyle.fontFamily,
                          fontSize: `${previewCaptionStyle.fontSizePx}px`,
                          fontWeight: basePreset.bold ? 700 : 400,
                          textShadow: previewCaptionStyle.textShadow,
                          backgroundColor: previewCaptionStyle.backgroundColor,
                        }}
                      >
                        {lineWords.map((word, idx) => (
                          <span
                            key={`${word}-${idx}`}
                            style={{
                              color:
                                idx < activeCount
                                  ? kit.primaryHex
                                  : kit.secondaryHex,
                            }}
                          >
                            {word}
                            {idx < lineWords.length - 1 ? " " : ""}
                          </span>
                        ))}
                      </div>
                    </div>
                  </div>

                  <p className="mt-4 text-center text-[11px] text-text-muted">
                    Font: <strong className="text-text-main">{kit.fontName}</strong>{" "}
                    • {kit.fontSize}px • {kit.wordsPerLine} words/line • Height{" "}
                    {kit.marginV}px
                  </p>
                </div>
              </div>
            </form>
          )}
        </main>
      </div>
    </div>
  );
}

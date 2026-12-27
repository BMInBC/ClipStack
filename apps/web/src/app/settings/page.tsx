"use client";

import { useCallback, useEffect, useState } from "react";
import { Icon } from "@iconify/react";
import {
  type BrandCaptionStyle,
  type BrandKit,
  DEFAULT_BRAND_KIT,
  type LogoOverlayPosition,
  type PlanTier,
} from "@clipstack/shared";
import { StudioNav } from "@/components/StudioNav";
import {
  buildBrandKitSavePayload,
  canSaveBrandKitSettings,
} from "@/lib/settings-form";

const FONT_OPTIONS = ["Inter", "Geist", "DejaVu Sans", "Liberation Sans"];

export default function SettingsPage() {
  const [kit, setKit] = useState<BrandKit>(DEFAULT_BRAND_KIT);
  const [scope, setScope] = useState<"personal" | "team">("team");
  const [hasTeam, setHasTeam] = useState(false);
  const [teamName, setTeamName] = useState<string | null>(null);
  const [planTier, setPlanTier] = useState<PlanTier>("free");
  const [locked, setLocked] = useState(false);
  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  const [uploadingLogo, setUploadingLogo] = useState(false);

  const [newPresetLabel, setNewPresetLabel] = useState("");
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedBanner, setSavedBanner] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadBrandKit = useCallback(async (requestedScope: "personal" | "team") => {
    setLoading(true);
    setLoaded(false);
    setLoadError(null);
    setSavedBanner(false);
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
        scope?: "personal" | "team";
        team?: { id: string; name: string } | null;
      };
      if (!data.brandKit) {
        setLoadError("Brand kit settings could not be loaded.");
        return;
      }
      setKit({
        ...DEFAULT_BRAND_KIT,
        ...data.brandKit,
        voiceSamples: data.brandKit.voiceSamples ?? [],
        customStyles: data.brandKit.customStyles ?? [],
      });
      setLogoUrl(data.logoUrl ?? null);
      if (data.planTier) setPlanTier(data.planTier);
      setLocked(Boolean(data.locked));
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
    void loadBrandKit(scope);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const canSave = canSaveBrandKitSettings({ loading, loaded, locked, saving });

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
        setKit({
          ...DEFAULT_BRAND_KIT,
          ...data.brandKit,
          customStyles: data.brandKit.customStyles ?? [],
        });
      }
      if (data.logoUrl !== undefined) setLogoUrl(data.logoUrl);
      setSavedBanner(true);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Save failed");
    } finally {
      setSaving(false);
    }
  };

  const handleLogoUpload = async (file: File | undefined) => {
    if (!file || locked) return;
    setUploadingLogo(true);
    setErrorMsg(null);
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
      setKit((prev) => ({ ...prev, logoR2Key: data.logoR2Key! }));
      setLogoUrl(data.logoUrl ?? null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Logo upload failed");
    } finally {
      setUploadingLogo(false);
    }
  };

  const handleAddCustomStyle = () => {
    const label = newPresetLabel.trim();
    if (!label || locked) return;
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
    setNewPresetLabel("");
  };

  const handleRemoveCustomStyle = (id: string) => {
    setKit((prev) => ({
      ...prev,
      customStyles: (prev.customStyles ?? []).filter((s) => s.id !== id),
    }));
  };

  return (
    <div className="relative min-h-screen bg-[#ececea] text-[#111111]">
      <div className="relative z-10 flex min-h-screen flex-col">
        <StudioNav />

        <main className="mx-auto w-full max-w-[1320px] flex-1 px-4 py-8 sm:px-6 lg:px-8">
          <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
            <div>
              <span className="font-script text-[18px]">( brand kit )</span>
              <h1 className="mt-0.5 text-3xl font-medium tracking-[-0.03em] text-[#111111] sm:text-4xl">
                Logo, Fonts, Colors &amp; Caption Presets
              </h1>
              <p className="mt-1 text-sm text-[#6f6f6d]">
                Save your brand logo, typography, caption colors, and reusable
                caption style presets (`style_id`) applied during MP4 export.
              </p>
            </div>

            {hasTeam && (
              <div className="flex items-center gap-1 rounded-full border border-black/10 bg-white p-1">
                <button
                  type="button"
                  onClick={() => void loadBrandKit("team")}
                  className={`rounded-full px-3.5 py-1 text-xs font-medium transition ${
                    scope === "team"
                      ? "bg-[#111111] text-white"
                      : "text-[#6f6f6d] hover:text-[#111111]"
                  }`}
                >
                  Team ({teamName})
                </button>
                <button
                  type="button"
                  onClick={() => void loadBrandKit("personal")}
                  className={`rounded-full px-3.5 py-1 text-xs font-medium transition ${
                    scope === "personal"
                      ? "bg-[#111111] text-white"
                      : "text-[#6f6f6d] hover:text-[#111111]"
                  }`}
                >
                  Personal
                </button>
              </div>
            )}
          </div>

          {locked && !loading && (
            <div className="mb-6 flex items-center gap-3 rounded-2xl border border-[#f2503f]/30 bg-white px-5 py-4 text-sm text-[#111111]">
              <Icon
                icon="solar:lock-keyhole-linear"
                className="h-5 w-5 shrink-0 text-[#f2503f]"
              />
              <span>
                Custom Brand Kits (logo overlay, custom typography, saved caption
                style presets) are unlocked on <strong>Starter</strong> and{" "}
                <strong>Pro</strong> plans (current plan: {planTier.toUpperCase()}).
              </span>
            </div>
          )}

          {loading ? (
            <div className="glass-card-subtle h-96 animate-pulse rounded-[28px]" />
          ) : !loaded ? (
            <div className="glass-card flex flex-wrap items-center justify-between gap-4 rounded-[28px] p-6">
              <div>
                <p className="text-sm font-semibold text-[#111111]">
                  Couldn&apos;t load your Brand Kit settings
                </p>
                <p className="mt-1 text-xs text-[#6f6f6d]">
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
              <div className="glass-card space-y-6 rounded-[28px] p-6 sm:p-8 lg:col-span-7">
                <div className="grid gap-5 sm:grid-cols-2">
                  <div>
                    <label className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-[#6f6f6d]">
                      Caption Font
                    </label>
                    <select
                      disabled={locked}
                      value={kit.fontName}
                      onChange={(e) =>
                        setKit({ ...kit, fontName: e.target.value })
                      }
                      className="mt-2 w-full rounded-xl border border-black/10 bg-[#ececea]/60 px-3.5 py-2.5 text-sm text-[#111111] focus:border-[#f2503f] focus:bg-white focus:outline-none disabled:opacity-60"
                    >
                      {FONT_OPTIONS.map((f) => (
                        <option key={f} value={f}>
                          {f}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-[#6f6f6d]">
                      Font Size ({kit.fontSize}px)
                    </label>
                    <input
                      type="range"
                      disabled={locked}
                      min={36}
                      max={96}
                      value={kit.fontSize}
                      onChange={(e) =>
                        setKit({
                          ...kit,
                          fontSize: Number.parseInt(e.target.value, 10),
                        })
                      }
                      className="mt-4 w-full accent-[#f2503f]"
                    />
                  </div>
                </div>

                <div className="grid gap-5 sm:grid-cols-3">
                  <div>
                    <label className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-[#6f6f6d]">
                      Active Highlight
                    </label>
                    <div className="mt-2 flex items-center gap-2 rounded-xl border border-black/10 bg-[#ececea]/60 px-3 py-2">
                      <input
                        type="color"
                        disabled={locked}
                        value={kit.primaryHex}
                        onChange={(e) =>
                          setKit({
                            ...kit,
                            primaryHex: e.target.value.toUpperCase(),
                          })
                        }
                        className="h-7 w-7 cursor-pointer rounded border-0 bg-transparent"
                      />
                      <span className="font-mono-tech text-xs font-medium text-[#111111]">
                        {kit.primaryHex}
                      </span>
                    </div>
                  </div>

                  <div>
                    <label className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-[#6f6f6d]">
                      Upcoming Text
                    </label>
                    <div className="mt-2 flex items-center gap-2 rounded-xl border border-black/10 bg-[#ececea]/60 px-3 py-2">
                      <input
                        type="color"
                        disabled={locked}
                        value={kit.secondaryHex}
                        onChange={(e) =>
                          setKit({
                            ...kit,
                            secondaryHex: e.target.value.toUpperCase(),
                          })
                        }
                        className="h-7 w-7 cursor-pointer rounded border-0 bg-transparent"
                      />
                      <span className="font-mono-tech text-xs font-medium text-[#111111]">
                        {kit.secondaryHex}
                      </span>
                    </div>
                  </div>

                  <div>
                    <label className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-[#6f6f6d]">
                      Outline Color
                    </label>
                    <div className="mt-2 flex items-center gap-2 rounded-xl border border-black/10 bg-[#ececea]/60 px-3 py-2">
                      <input
                        type="color"
                        disabled={locked}
                        value={kit.outlineHex}
                        onChange={(e) =>
                          setKit({
                            ...kit,
                            outlineHex: e.target.value.toUpperCase(),
                          })
                        }
                        className="h-7 w-7 cursor-pointer rounded border-0 bg-transparent"
                      />
                      <span className="font-mono-tech text-xs font-medium text-[#111111]">
                        {kit.outlineHex}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="grid gap-5 sm:grid-cols-2">
                  <div>
                    <label className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-[#6f6f6d]">
                      Bottom Safe-Zone Margin ({kit.marginV}px)
                    </label>
                    <input
                      type="range"
                      disabled={locked}
                      min={120}
                      max={620}
                      step={10}
                      value={kit.marginV}
                      onChange={(e) =>
                        setKit({
                          ...kit,
                          marginV: Number.parseInt(e.target.value, 10),
                        })
                      }
                      className="mt-3 w-full accent-[#f2503f]"
                    />
                  </div>

                  <div>
                    <label className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-[#6f6f6d]">
                      Words Per Line ({kit.wordsPerLine})
                    </label>
                    <input
                      type="range"
                      disabled={locked}
                      min={2}
                      max={8}
                      value={kit.wordsPerLine}
                      onChange={(e) =>
                        setKit({
                          ...kit,
                          wordsPerLine: Number.parseInt(e.target.value, 10),
                        })
                      }
                      className="mt-3 w-full accent-[#f2503f]"
                    />
                  </div>
                </div>

                {/* Brand Logo Upload */}
                <div className="rounded-2xl border border-black/10 bg-[#ececea]/50 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <p className="font-mono-tech text-[10px] font-bold uppercase tracking-wider text-[#111111]">
                        Brand Logo Overlay
                      </p>
                      <p className="text-xs text-[#6f6f6d]">
                        PNG, WebP, or JPG up to 2 MB. Rendered on exports cleanly.
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <label className="cursor-pointer rounded-full border border-black/10 bg-white px-3.5 py-1.5 text-xs font-medium text-[#111111] hover:border-[#f2503f]">
                        <input
                          type="file"
                          disabled={locked || uploadingLogo}
                          accept="image/png,image/webp,image/jpeg"
                          className="hidden"
                          onChange={(e) =>
                            void handleLogoUpload(e.target.files?.[0])
                          }
                        />
                        {uploadingLogo ? "Uploading..." : "Upload Logo"}
                      </label>
                      {kit.logoR2Key && (
                        <button
                          type="button"
                          disabled={locked}
                          onClick={() => {
                            setKit({ ...kit, logoR2Key: null });
                            setLogoUrl(null);
                          }}
                          className="rounded-full border border-red-200 bg-white px-3 py-1.5 text-xs text-red-600 hover:bg-red-50"
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  </div>

                  {kit.logoR2Key && (
                    <div className="mt-4 grid gap-4 sm:grid-cols-3">
                      <div>
                        <label className="text-[11px] font-medium text-[#6f6f6d]">
                          Position
                        </label>
                        <select
                          disabled={locked}
                          value={kit.logoPosition ?? "top_right"}
                          onChange={(e) =>
                            setKit({
                              ...kit,
                              logoPosition: e.target.value as LogoOverlayPosition,
                            })
                          }
                          className="mt-1 w-full rounded-lg border border-black/10 bg-white px-2.5 py-1.5 text-xs"
                        >
                          <option value="top_left">Top Left</option>
                          <option value="top_right">Top Right</option>
                          <option value="bottom_left">Bottom Left</option>
                          <option value="bottom_right">Bottom Right</option>
                        </select>
                      </div>
                      <div>
                        <label className="text-[11px] font-medium text-[#6f6f6d]">
                          Size ({Math.round((kit.logoScale ?? 0.14) * 100)}%)
                        </label>
                        <input
                          type="range"
                          disabled={locked}
                          min={0.06}
                          max={0.28}
                          step={0.01}
                          value={kit.logoScale ?? 0.14}
                          onChange={(e) =>
                            setKit({
                              ...kit,
                              logoScale: Number.parseFloat(e.target.value),
                            })
                          }
                          className="mt-2 w-full accent-[#f2503f]"
                        />
                      </div>
                      <div>
                        <label className="text-[11px] font-medium text-[#6f6f6d]">
                          Opacity ({Math.round((kit.logoOpacity ?? 0.9) * 100)}%)
                        </label>
                        <input
                          type="range"
                          disabled={locked}
                          min={0.2}
                          max={1}
                          step={0.05}
                          value={kit.logoOpacity ?? 0.9}
                          onChange={(e) =>
                            setKit({
                              ...kit,
                              logoOpacity: Number.parseFloat(e.target.value),
                            })
                          }
                          className="mt-2 w-full accent-[#f2503f]"
                        />
                      </div>
                    </div>
                  )}
                </div>

                {/* Saved Caption Style Presets */}
                <div className="rounded-2xl border border-black/10 bg-[#ececea]/50 p-4">
                  <p className="font-mono-tech text-[10px] font-bold uppercase tracking-wider text-[#111111]">
                    Saved Caption Style Presets (`style_id`)
                  </p>
                  <p className="mt-0.5 text-xs text-[#6f6f6d]">
                    Snapshot your current font &amp; colors as a named preset to
                    apply inside any clip.
                  </p>
                  <div className="mt-3 flex gap-2">
                    <input
                      type="text"
                      disabled={locked}
                      value={newPresetLabel}
                      onChange={(e) => setNewPresetLabel(e.target.value)}
                      placeholder="Preset name (e.g. Coral Punch)"
                      className="flex-1 rounded-xl border border-black/10 bg-white px-3 py-2 text-xs"
                    />
                    <button
                      type="button"
                      disabled={locked || !newPresetLabel.trim()}
                      onClick={handleAddCustomStyle}
                      className="rounded-full border border-[#111111] bg-white px-4 py-2 text-xs font-medium text-[#111111] hover:bg-[#111111] hover:text-white disabled:opacity-45"
                    >
                      + Add Preset
                    </button>
                  </div>

                  {(kit.customStyles ?? []).length > 0 && (
                    <div className="mt-3 space-y-2">
                      {(kit.customStyles ?? []).map((st) => (
                        <div
                          key={st.id}
                          className="flex items-center justify-between rounded-xl border border-black/10 bg-white px-3 py-2 text-xs"
                        >
                          <div className="flex items-center gap-2">
                            <span
                              className="h-3.5 w-3.5 rounded-full border border-black/15"
                              style={{ backgroundColor: st.primaryHex }}
                            />
                            <span className="font-semibold text-[#111111]">
                              {st.label}
                            </span>
                            <span className="font-mono-tech text-[10px] text-[#6f6f6d]">
                              {st.fontName} {st.fontSize}px • {st.id}
                            </span>
                          </div>
                          <button
                            type="button"
                            disabled={locked}
                            onClick={() => handleRemoveCustomStyle(st.id)}
                            className="text-[#f2503f] hover:underline"
                          >
                            Remove
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {errorMsg && <p className="text-sm text-red-600">{errorMsg}</p>}
                {savedBanner && (
                  <div className="flex items-center gap-2 rounded-xl border border-black/10 bg-[#ececea] px-4 py-2.5 text-xs font-medium text-[#111111]">
                    <Icon
                      icon="solar:check-circle-bold"
                      className="h-4 w-4 text-[#f2503f]"
                    />
                    Brand Kit saved. New exports will use these settings.
                  </div>
                )}

                <div className="flex justify-end">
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

              {/* Live 9:16 Safe-Zone Caption Preview Card */}
              <div className="lg:col-span-5">
                <div className="glass-card sticky top-24 rounded-[28px] p-6">
                  <div className="flex items-center justify-between">
                    <span className="font-mono-tech text-[10px] font-bold uppercase tracking-wider text-[#6f6f6d]">
                      Live 9:16 Safe-Zone Preview
                    </span>
                    <span className="font-mono-tech rounded-full bg-[#111111] px-2.5 py-0.5 text-[10px] font-bold text-white">
                      Brand Kit
                    </span>
                  </div>

                  <div className="stage-dark relative mx-auto mt-5 aspect-[9/16] w-full max-w-[290px] overflow-hidden rounded-[22px] border border-white/15 shadow-2xl">
                    {logoUrl && (
                      <img
                        src={logoUrl}
                        alt="Brand logo preview"
                        style={{
                          width: `${Math.round((kit.logoScale ?? 0.14) * 100)}%`,
                          opacity: kit.logoOpacity ?? 0.9,
                        }}
                        className={`pointer-events-none absolute object-contain ${
                          kit.logoPosition === "top_left"
                            ? "left-3 top-3"
                            : kit.logoPosition === "bottom_left"
                              ? "bottom-3 left-3"
                              : kit.logoPosition === "bottom_right"
                                ? "bottom-3 right-3"
                                : "right-3 top-3"
                        }`}
                      />
                    )}

                    <div className="pointer-events-none absolute inset-x-3 top-6 flex justify-between text-[9px] font-medium uppercase tracking-wider text-white/35">
                      <span>Reels / Shorts</span>
                      <span>9:16</span>
                    </div>

                    <div
                      className="absolute inset-x-4 text-center font-bold leading-tight"
                      style={{
                        bottom: `${Math.min(48, Math.max(8, (kit.marginV / 1920) * 100))}%`,
                        fontFamily: kit.fontName,
                        fontSize: `${Math.round(kit.fontSize * 0.34)}px`,
                        textShadow: `0 2px 0 ${kit.outlineHex}, 0 -2px 0 ${kit.outlineHex}, 2px 0 0 ${kit.outlineHex}, -2px 0 0 ${kit.outlineHex}`,
                      }}
                    >
                      {["Turn", "one", "raw", "video"]
                        .slice(0, kit.wordsPerLine)
                        .map((word, idx) => (
                          <span
                            key={word}
                            style={{
                              color:
                                idx <= 1 ? kit.primaryHex : kit.secondaryHex,
                            }}
                          >
                            {word}{" "}
                          </span>
                        ))}
                    </div>
                  </div>
                </div>
              </div>
            </form>
          )}
        </main>
      </div>
    </div>
  );
}

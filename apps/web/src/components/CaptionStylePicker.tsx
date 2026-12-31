"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@iconify/react";
import {
  type BrandCaptionStyle,
  type BrandKit,
  CAPTION_PRESETS,
  type CaptionPresetConfig,
  type CaptionPresetId,
} from "@clipstack/shared";

export interface CaptionStyleUsageStat {
  styleId: string;
  count: number;
}

export interface CaptionStylePickerProps {
  value: string;
  onChange: (styleId: string) => void;
  brandKit: BrandKit;
  mostUsedByUser?: CaptionStyleUsageStat[];
  popularOnClipStack?: CaptionStyleUsageStat[];
  disabled?: boolean;
}

interface PreviewCardItem {
  id: string;
  label: string;
  fontName: string;
  primaryHex: string;
  secondaryHex: string;
  outlineHex: string;
  outlineWidth: number;
  shadowDepth: number;
  bold: boolean;
  borderStyle: 1 | 3;
  uppercase?: boolean;
  lowercase?: boolean;
  wordsPerLineOverride?: number;
  activeWordBoxHex?: string;
  badge?: string;
}

function presetToPreviewCard(
  preset: CaptionPresetConfig,
  brandKit: BrandKit,
  badge?: string,
): PreviewCardItem {
  const inheritsBrandPalette = preset.id === "karaoke_lime";
  return {
    id: preset.id,
    label: preset.label,
    fontName: preset.fontName || brandKit.fontName || "Inter",
    primaryHex: inheritsBrandPalette ? brandKit.primaryHex : preset.primaryHex,
    secondaryHex: inheritsBrandPalette
      ? brandKit.secondaryHex
      : preset.secondaryHex,
    outlineHex: inheritsBrandPalette ? brandKit.outlineHex : preset.outlineHex,
    outlineWidth: preset.outlineWidth,
    shadowDepth: preset.shadowDepth,
    bold: preset.bold,
    borderStyle: preset.borderStyle,
    uppercase: preset.uppercase,
    lowercase: preset.lowercase,
    wordsPerLineOverride: preset.wordsPerLineOverride,
    activeWordBoxHex: preset.activeWordBoxHex,
    badge,
  };
}

function customStyleToPreviewCard(style: BrandCaptionStyle): PreviewCardItem {
  return {
    id: style.id,
    label: style.label,
    fontName: style.fontName || "Inter",
    primaryHex: style.primaryHex,
    secondaryHex: style.secondaryHex,
    outlineHex: style.outlineHex,
    outlineWidth: style.borderStyle === 3 ? 6 : 4,
    shadowDepth: style.borderStyle === 3 ? 0 : 2,
    bold: true,
    borderStyle: style.borderStyle,
    badge: "Brand",
  };
}

function buildTextShadow(outlineHex: string, outlineWidth: number, shadowDepth: number): string {
  const parts: string[] = [];
  if (outlineWidth >= 2) {
    const px = Math.min(2.5, Math.max(1, outlineWidth * 0.35));
    parts.push(
      `-${px}px -${px}px 0 ${outlineHex}`,
      `${px}px -${px}px 0 ${outlineHex}`,
      `-${px}px ${px}px 0 ${outlineHex}`,
      `${px}px ${px}px 0 ${outlineHex}`,
    );
  }
  if (shadowDepth > 0) {
    parts.push(`0 ${Math.min(4, shadowDepth)}px ${Math.min(8, shadowDepth * 2)}px rgba(0,0,0,0.85)`);
  }
  return parts.join(", ");
}

function CaptionStyleCard({
  item,
  selected,
  disabled,
  onSelect,
}: {
  item: PreviewCardItem;
  selected: boolean;
  disabled?: boolean;
  onSelect: () => void;
}) {
  const sampleWords =
    item.wordsPerLineOverride === 1 ? ["PUNCH"] : ["WATCH", "THIS"];
  const formatWord = (w: string) =>
    item.uppercase ? w.toUpperCase() : item.lowercase ? w.toLowerCase() : w[0] + w.slice(1).toLowerCase();

  const isPillBox = item.borderStyle === 3 && !item.activeWordBoxHex;
  const textShadow = isPillBox
    ? "none"
    : buildTextShadow(item.outlineHex, item.outlineWidth, item.shadowDepth);

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onSelect}
      className={`group flex flex-col overflow-hidden rounded-xl border text-left transition ${
        selected
          ? "border-[#f2503f] ring-2 ring-[#f2503f]/25 bg-[var(--surface-card)]"
          : "border-[var(--surface-border)] bg-[var(--surface-card)] hover:border-[#f2503f]/60"
      } disabled:opacity-50`}
    >
      {/* Visual thumbnail preview */}
      <div
        className="relative flex h-12 w-full items-center justify-center overflow-hidden px-2"
        style={{
          background:
            "radial-gradient(circle at 50% 35%, #2b2b33 0%, #141418 100%)",
        }}
      >
        <div
          className="inline-flex max-w-full items-center justify-center gap-1 truncate px-1.5 py-0.5 leading-none"
          style={{
            fontFamily: `"${item.fontName}", sans-serif`,
            fontWeight: item.bold ? 800 : 400,
            fontSize: item.wordsPerLineOverride === 1 ? "18px" : "13px",
            backgroundColor: isPillBox ? item.outlineHex : "transparent",
            borderRadius: isPillBox ? "5px" : undefined,
            textShadow,
          }}
        >
          {sampleWords.map((w, idx) => {
            const isActive = idx === sampleWords.length - 1;
            const text = formatWord(w);
            if (item.activeWordBoxHex && isActive) {
              return (
                <span
                  key={w}
                  className="rounded px-1 py-0.5"
                  style={{
                    backgroundColor: item.activeWordBoxHex,
                    color: item.primaryHex,
                    textShadow: "none",
                  }}
                >
                  {text}
                </span>
              );
            }
            return (
              <span
                key={w}
                style={{
                  color: isActive ? item.primaryHex : item.secondaryHex,
                }}
              >
                {text}
              </span>
            );
          })}
        </div>
      </div>

      {/* Style label */}
      <div className="flex items-center justify-between gap-1 px-2 py-1.5">
        <span className="truncate text-[11px] font-semibold text-[var(--text-main)]">
          {item.label}
        </span>
        {item.badge && (
          <span className="shrink-0 rounded bg-[var(--surface-raised)] px-1 py-0.5 text-[9px] font-medium text-[var(--text-muted)]">
            {item.badge}
          </span>
        )}
      </div>
    </button>
  );
}

export function CaptionStylePicker({
  value,
  onChange,
  brandKit,
  mostUsedByUser = [],
  popularOnClipStack = [],
  disabled,
}: CaptionStylePickerProps) {
  const [open, setOpen] = useState(false);
  const [showAllStyles, setShowAllStyles] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (containerRef.current && target && !containerRef.current.contains(target)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  const allBuiltIn = useMemo(
    () =>
      (Object.values(CAPTION_PRESETS) as CaptionPresetConfig[]).map((p) =>
        presetToPreviewCard(p, brandKit),
      ),
    [brandKit],
  );

  const customCards = useMemo(
    () => (brandKit.customStyles ?? []).map(customStyleToPreviewCard),
    [brandKit.customStyles],
  );

  const cardById = useMemo(() => {
    const map = new Map<string, PreviewCardItem>();
    for (const c of allBuiltIn) map.set(c.id, c);
    for (const c of customCards) map.set(c.id, c);
    return map;
  }, [allBuiltIn, customCards]);

  const selectedCard = cardById.get(value) ?? allBuiltIn[0] ?? null;

  const mostUsedCards = useMemo(() => {
    const out: PreviewCardItem[] = [];
    for (const stat of mostUsedByUser) {
      const card = cardById.get(stat.styleId);
      if (card) {
        out.push({
          ...card,
          badge: `${stat.count}×`,
        });
      }
    }
    return out;
  }, [mostUsedByUser, cardById]);

  const recommendedCards = useMemo(
    () =>
      (Object.values(CAPTION_PRESETS) as CaptionPresetConfig[])
        .filter((p) => p.recommended)
        .map((p) => presetToPreviewCard(p, brandKit)),
    [brandKit],
  );

  const popularCards = useMemo(() => {
    const out: PreviewCardItem[] = [];
    for (const stat of popularOnClipStack) {
      const card = cardById.get(stat.styleId);
      if (card) out.push(card);
    }
    return out;
  }, [popularOnClipStack, cardById]);

  const handleSelectStyle = (styleId: string) => {
    onChange(styleId);
    setOpen(false);
  };

  const renderSection = (title: string, items: PreviewCardItem[]) => {
    if (items.length === 0) return null;
    return (
      <div className="space-y-1.5">
        <p className="font-mono-tech text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
          {title}
        </p>
        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
          {items.map((item) => (
            <CaptionStyleCard
              key={`${title}-${item.id}`}
              item={item}
              selected={value === item.id}
              disabled={disabled}
              onSelect={() => handleSelectStyle(item.id)}
            />
          ))}
        </div>
      </div>
    );
  };

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => {
          if (disabled) return;
          setOpen((prev) => !prev);
        }}
        className="flex w-full items-center justify-between gap-2.5 rounded-xl border border-[var(--surface-border)] bg-[var(--surface-card)] px-3 py-2 text-left transition hover:border-[#f2503f]/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#f2503f] disabled:cursor-not-allowed disabled:opacity-50"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          {selectedCard && (
            <span
              aria-hidden="true"
              className="inline-flex h-7 shrink-0 items-center rounded-lg px-2 text-[10px] font-extrabold leading-none"
              style={{
                background: "linear-gradient(135deg, #1b1b20 0%, #0f0f12 100%)",
                fontFamily: `"${selectedCard.fontName}", system-ui, sans-serif`,
              }}
            >
              <span style={{ color: selectedCard.secondaryHex }}>
                {selectedCard.uppercase ? "AA" : selectedCard.lowercase ? "aa" : "Aa"}
              </span>
              <span
                className="ml-0.5 rounded px-0.5"
                style={{
                  color: selectedCard.activeWordBoxHex ? "#ffffff" : selectedCard.primaryHex,
                  backgroundColor: selectedCard.activeWordBoxHex ?? "transparent",
                }}
              >
                {selectedCard.uppercase ? "BB" : selectedCard.lowercase ? "bb" : "Bb"}
              </span>
            </span>
          )}
          <div className="min-w-0">
            <p className="truncate text-xs font-semibold text-[var(--text-main)]">
              {selectedCard?.label ?? value}
            </p>
            <p className="text-[10px] text-[var(--text-muted)]">
              {open ? "Choose a caption style" : "Click to change caption style"}
            </p>
          </div>
        </div>
        <Icon
          icon="solar:alt-arrow-down-linear"
          className={`h-4 w-4 shrink-0 text-[var(--text-muted)] transition-transform ${
            open ? "rotate-180" : ""
          }`}
        />
      </button>

      {open && (
        <div className="mt-2 max-h-[460px] space-y-3 overflow-y-auto rounded-2xl border border-[var(--surface-border)] bg-[var(--surface-card)] p-3 shadow-lg">
          {renderSection("Your most used", mostUsedCards)}
          {renderSection("Recommended", recommendedCards)}
          {renderSection("Brand presets", customCards)}
          {renderSection("Popular on ClipStack", popularCards)}

          {/* Expandable "All styles" dropdown */}
          <div className="rounded-xl border border-[var(--surface-border)] bg-[var(--surface-raised)]/40">
            <button
              type="button"
              aria-expanded={showAllStyles}
              onClick={() => setShowAllStyles((prev) => !prev)}
              className="flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left transition hover:bg-black/[0.04] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#f2503f] dark:hover:bg-white/[0.06]"
            >
              <span className="font-mono-tech text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                All styles ({allBuiltIn.length})
              </span>
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--text-muted)]">
                <span>{showAllStyles ? "Hide" : "Show all"}</span>
                <Icon
                  icon="solar:alt-arrow-down-linear"
                  className={`h-3.5 w-3.5 transition-transform ${
                    showAllStyles ? "rotate-180" : ""
                  }`}
                />
              </span>
            </button>

            {showAllStyles && (
              <div className="border-t border-[var(--surface-border)] p-2.5">
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                  {allBuiltIn.map((item) => (
                    <CaptionStyleCard
                      key={`all-${item.id}`}
                      item={item}
                      selected={value === item.id}
                      disabled={disabled}
                      onSelect={() => handleSelectStyle(item.id)}
                    />
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

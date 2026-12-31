import type { BrandKit, BrandKitPatch } from "@clipstack/shared";

export const CAPTION_FONT_OPTIONS = [
  "Inter",
  "Geist",
  "Montserrat ExtraBold",
  "Poppins",
  "Anton",
  "Bebas Neue",
  "Bangers",
  "Luckiest Guy",
  "DejaVu Sans",
  "Liberation Sans",
] as const;

const BRAND_KIT_DEFAULTS: BrandKit = {
  fontName: "Inter",
  fontSize: 64,
  primaryHex: "#C8F542",
  secondaryHex: "#FFFFFF",
  outlineHex: "#000000",
  marginV: 340,
  wordsPerLine: 4,
  voiceSamples: [],
  logoR2Key: null,
  logoPosition: "top_right",
  logoScale: 0.14,
  logoOpacity: 0.9,
  customStyles: [],
};

export interface BrandKitSaveGuardState {
  loading: boolean;
  loaded: boolean;
  locked: boolean;
  saving: boolean;
  canEdit?: boolean;
}

/**
 * Prevents saving default Brand Kit values before existing settings have
 * successfully loaded from the server (or while locked / read-only / saving).
 */
export function canSaveBrandKitSettings(state: BrandKitSaveGuardState): boolean {
  if (state.canEdit === false) return false;
  return !state.loading && state.loaded && !state.locked && !state.saving;
}

/**
 * Builds the PATCH payload containing only the fields edited by the Settings
 * form so fields not edited by the form (such as voiceSamples) are never sent
 * or overwritten.
 */
export function buildBrandKitSavePayload(kit: BrandKit): BrandKitPatch {
  return {
    fontName: kit.fontName,
    fontSize: kit.fontSize,
    primaryHex: kit.primaryHex,
    secondaryHex: kit.secondaryHex,
    outlineHex: kit.outlineHex,
    marginV: kit.marginV,
    wordsPerLine: kit.wordsPerLine,
    logoR2Key: kit.logoR2Key ?? null,
    logoPosition: kit.logoPosition ?? "top_right",
    logoScale: kit.logoScale ?? 0.14,
    logoOpacity: kit.logoOpacity ?? 0.9,
    customStyles: kit.customStyles ?? [],
  };
}

export function hasUnsavedBrandKitChanges(
  current: BrandKit,
  saved: BrandKit | null,
): boolean {
  if (!saved) return false;
  return (
    JSON.stringify(buildBrandKitSavePayload(current)) !==
    JSON.stringify(buildBrandKitSavePayload(saved))
  );
}

/**
 * Resets typography, colors, caption height, words per line, and logo layout
 * back to ClipStack defaults while preserving uploaded logo and voice samples
 * unless the user explicitly removes them.
 */
export function resetBrandKitToDefaults(current: BrandKit): BrandKit {
  return {
    ...BRAND_KIT_DEFAULTS,
    voiceSamples: current.voiceSamples ?? [],
    logoR2Key: current.logoR2Key ?? null,
    logoPosition: "top_right",
    logoScale: 0.14,
    logoOpacity: 0.9,
    customStyles: current.customStyles ?? [],
  };
}

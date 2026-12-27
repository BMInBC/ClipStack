import type { BrandKit, BrandKitPatch } from "@clipstack/shared";

export interface BrandKitSaveGuardState {
  loading: boolean;
  loaded: boolean;
  locked: boolean;
  saving: boolean;
}

/**
 * Prevents saving default Brand Kit values before existing settings have
 * successfully loaded from the server (or while locked / already saving).
 */
export function canSaveBrandKitSettings(state: BrandKitSaveGuardState): boolean {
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
    ...(kit.logoPosition !== undefined ? { logoPosition: kit.logoPosition } : {}),
    ...(kit.logoScale !== undefined ? { logoScale: kit.logoScale } : {}),
    ...(kit.logoOpacity !== undefined ? { logoOpacity: kit.logoOpacity } : {}),
    customStyles: kit.customStyles ?? [],
  };
}

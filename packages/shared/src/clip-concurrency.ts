export type ClipFieldDomain = "title" | "segments" | "layout" | "captions";

export const CLIP_CONFLICT_MESSAGE = "This clip was changed by someone else";

export interface ClipPatchDomainInput {
  title?: unknown;
  title_option_style?: unknown;
  restore_ai_title?: unknown;
  regenerate_title_options?: unknown;
  start_sec?: unknown;
  end_sec?: unknown;
  start_ms?: unknown;
  end_ms?: unknown;
  segments?: unknown;
  reset_boundaries?: unknown;
  transitions?: unknown;
  layout_mode?: unknown;
  aspect_ratio?: unknown;
  resolution?: unknown;
  moving_subject_track?: unknown;
  crop_by_aspect?: unknown;
  crop_config?: unknown;
  caption_preset?: unknown;
  style_id?: unknown;
}

/**
 * Identifies which logical clip field domains are modified by a PATCH payload
 * so concurrent edits to different domains can be safely merged while edits to
 * the same domain trigger a 409 conflict.
 */
export function getClipPatchDomains(
  patch: ClipPatchDomainInput,
): ClipFieldDomain[] {
  const domains: ClipFieldDomain[] = [];
  if (
    patch.title !== undefined ||
    patch.title_option_style !== undefined ||
    patch.restore_ai_title === true ||
    patch.regenerate_title_options === true
  ) {
    domains.push("title");
  }
  if (
    patch.segments !== undefined ||
    patch.start_sec !== undefined ||
    patch.end_sec !== undefined ||
    patch.start_ms !== undefined ||
    patch.end_ms !== undefined ||
    patch.reset_boundaries === true ||
    patch.transitions !== undefined
  ) {
    domains.push("segments");
  }
  if (
    patch.layout_mode !== undefined ||
    patch.aspect_ratio !== undefined ||
    patch.resolution !== undefined ||
    patch.moving_subject_track !== undefined ||
    patch.crop_by_aspect !== undefined ||
    patch.crop_config !== undefined
  ) {
    domains.push("layout");
  }
  if (patch.caption_preset !== undefined || patch.style_id !== undefined) {
    domains.push("captions");
  }
  return domains;
}

export function checkClipFieldVersionConflict(
  serverVersions: Record<string, number> | null | undefined,
  expectedVersions: Record<string, number> | null | undefined,
  touchedDomains: ClipFieldDomain[],
): { conflict: boolean; conflictingFields: ClipFieldDomain[] } {
  if (!expectedVersions || touchedDomains.length === 0) {
    return { conflict: false, conflictingFields: [] };
  }
  const server = serverVersions ?? {};
  const conflictingFields: ClipFieldDomain[] = [];
  for (const domain of touchedDomains) {
    const serverVer =
      typeof server[domain] === "number" && Number.isFinite(server[domain])
        ? server[domain]!
        : 0;
    const expectedVer =
      typeof expectedVersions[domain] === "number" &&
      Number.isFinite(expectedVersions[domain])
        ? expectedVersions[domain]!
        : 0;
    if (serverVer !== expectedVer) {
      conflictingFields.push(domain);
    }
  }
  return {
    conflict: conflictingFields.length > 0,
    conflictingFields,
  };
}

export function bumpClipFieldVersions(
  serverVersions: Record<string, number> | null | undefined,
  touchedDomains: ClipFieldDomain[],
): Record<string, number> {
  const next: Record<string, number> = { ...(serverVersions ?? {}) };
  for (const domain of touchedDomains) {
    const prev =
      typeof next[domain] === "number" && Number.isFinite(next[domain])
        ? next[domain]!
        : 0;
    next[domain] = prev + 1;
  }
  return next;
}

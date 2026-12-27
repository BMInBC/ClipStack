import type { TeamRole } from "@clipstack/shared";

export type AssetEditDecision =
  | { allowed: true; role: TeamRole }
  | { allowed: false; status: 403 | 404; error: string };

/**
 * Evaluates whether a caller with the given resolved project access can edit
 * a written asset. Team owners and editors are allowed; viewers get 403;
 * outsiders (no project access) get 404.
 */
export function evaluateAssetEditPermission(
  access: { role: TeamRole } | null,
): AssetEditDecision {
  if (!access) {
    return { allowed: false, status: 404, error: "Written asset not found" };
  }
  if (access.role !== "owner" && access.role !== "editor") {
    return {
      allowed: false,
      status: 403,
      error: `This action requires owner or editor permission in this workspace (your role: ${access.role}).`,
    };
  }
  return { allowed: true, role: access.role };
}

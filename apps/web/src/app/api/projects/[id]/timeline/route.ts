import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "@/lib/auth";
import { syncWebProjectEditTimeline } from "@/lib/timeline-sync";
import { resolveProjectAccess } from "@/lib/workspace";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const { id } = await context.params;
    const access = await resolveProjectAccess(auth.user.id, id, {
      includeEditTimeline: true,
    });
    if (!access) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    const timeline =
      access.project.edit_timeline ?? (await syncWebProjectEditTimeline(id));

    return NextResponse.json({ timeline });
  } catch (err) {
    console.error("[GET /api/projects/[id]/timeline]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load timeline" },
      { status: 500 },
    );
  }
}

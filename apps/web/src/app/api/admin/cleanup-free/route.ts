import { NextResponse } from "next/server";
import { requireAdminUser } from "@/lib/auth";
import { getMediaFastQueue } from "@/lib/redis";

export async function POST(request: Request) {
  try {
    const auth = await requireAdminUser(request);
    if (auth.response) return auth.response;

    const queue = getMediaFastQueue();
    const job = await queue.add("cleanup_expired_media", {});

    return NextResponse.json({
      queued: true,
      jobId: job.id,
    });
  } catch (err) {
    console.error("[POST /api/admin/cleanup-free]", err);
    return NextResponse.json(
      { error: "Failed to queue Free-tier history cleanup" },
      { status: 500 },
    );
  }
}

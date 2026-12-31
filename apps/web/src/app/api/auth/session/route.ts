import { NextResponse } from "next/server";
import {
  resolveAuthenticatedSession,
  SESSION_COOKIE_NAME,
  upsertUserFromFirebaseToken,
  verifyFirebaseIdToken,
} from "@/lib/auth";
import {
  getUserRemovedTeamNotice,
  getUserWorkspaceSummaries,
} from "@/lib/workspace";

function safeErrorCode(err: unknown): string {
  if (err && typeof err === "object" && "code" in err) {
    return String((err as { code?: unknown }).code);
  }
  return err instanceof Error ? err.name : "unknown";
}

function clearSessionCookie(response: NextResponse): NextResponse {
  response.cookies.set({
    name: SESSION_COOKIE_NAME,
    value: "",
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 0,
  });
  return response;
}

export async function GET(request: Request) {
  const session = await resolveAuthenticatedSession(request);
  if (session.status === "unavailable") {
    return NextResponse.json(
      {
        error: "Account service is temporarily unavailable. Please try again shortly.",
        code: "SERVICE_UNAVAILABLE",
      },
      { status: 503 },
    );
  }
  if (session.status === "unauthenticated") {
    const response = NextResponse.json(
      { user: null, planSummary: null, authenticated: false },
      { status: 401 },
    );
    return clearSessionCookie(response);
  }
  const [workspaces, removedTeamNotice] = await Promise.all([
    getUserWorkspaceSummaries(session.user.id).catch(() => null),
    getUserRemovedTeamNotice(session.user.id).catch(() => null),
  ]);
  return NextResponse.json({
    user: session.user,
    planSummary: workspaces?.personal ?? null,
    personalPlanSummary: workspaces?.personal ?? null,
    teamPlanSummary: workspaces?.team ?? null,
    removedTeamNotice,
    authenticated: true,
  });
}

export async function POST(request: Request) {
  let idToken = "";
  try {
    const body = (await request.json()) as { idToken?: unknown };
    idToken = typeof body?.idToken === "string" ? body.idToken.trim() : "";
  } catch {
    return NextResponse.json(
      { error: "Invalid request body" },
      { status: 400 },
    );
  }

  if (!idToken) {
    return NextResponse.json(
      { error: "Missing Firebase idToken" },
      { status: 400 },
    );
  }

  let verified;
  try {
    verified = await verifyFirebaseIdToken(idToken);
  } catch (err) {
    console.warn(`[POST /api/auth/session] token verification failed (${safeErrorCode(err)})`);
    const response = NextResponse.json(
      { error: "Failed to verify Firebase session" },
      { status: 401 },
    );
    return clearSessionCookie(response);
  }

  try {
    const user = await upsertUserFromFirebaseToken(verified);
    const [workspaces, removedTeamNotice] = await Promise.all([
      getUserWorkspaceSummaries(user.id).catch(() => null),
      getUserRemovedTeamNotice(user.id).catch(() => null),
    ]);

    const response = NextResponse.json({
      user,
      planSummary: workspaces?.personal ?? null,
      personalPlanSummary: workspaces?.personal ?? null,
      teamPlanSummary: workspaces?.team ?? null,
      removedTeamNotice,
    });
    response.cookies.set({
      name: SESSION_COOKIE_NAME,
      value: idToken,
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 60 * 60, // 1 hour (Firebase client refreshes ID tokens automatically)
    });
    return response;
  } catch (err) {
    const code = safeErrorCode(err);
    console.error(`[POST /api/auth/session] db error (${code})`);
    // Do NOT clear the session cookie or return 401 on database/resource errors (e.g. 53000),
    // otherwise the client falsely signs out and triggers a login retry storm.
    return NextResponse.json(
      {
        error: "Database temporarily unavailable. Please try again in a moment.",
        code: "SERVICE_UNAVAILABLE",
      },
      { status: 503 },
    );
  }
}

export async function DELETE() {
  const response = NextResponse.json({ ok: true });
  return clearSessionCookie(response);
}

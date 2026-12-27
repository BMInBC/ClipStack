import { NextResponse } from "next/server";
import {
  getAuthenticatedUser,
  SESSION_COOKIE_NAME,
  upsertUserFromFirebaseToken,
  verifyFirebaseIdToken,
} from "@/lib/auth";
import { getUserPlanAndCreditSummary } from "@/lib/workspace";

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
  const user = await getAuthenticatedUser(request);
  if (!user) {
    const response = NextResponse.json(
      { user: null, planSummary: null, authenticated: false },
      { status: 401 },
    );
    return clearSessionCookie(response);
  }
  const planSummary = await getUserPlanAndCreditSummary(user.id).catch(
    () => null,
  );
  return NextResponse.json({ user, planSummary, authenticated: true });
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { idToken?: unknown };
    const idToken =
      typeof body?.idToken === "string" ? body.idToken.trim() : "";

    if (!idToken) {
      return NextResponse.json(
        { error: "Missing Firebase idToken" },
        { status: 400 },
      );
    }

    const verified = await verifyFirebaseIdToken(idToken);
    const user = await upsertUserFromFirebaseToken(verified);
    const planSummary = await getUserPlanAndCreditSummary(user.id).catch(
      () => null,
    );

    const response = NextResponse.json({ user, planSummary });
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
    const code =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code)
        : err instanceof Error
          ? err.name
          : "unknown";
    console.warn(`[POST /api/auth/session] failed (${code})`);
    const response = NextResponse.json(
      {
        error: "Failed to verify Firebase session",
      },
      { status: 401 },
    );
    return clearSessionCookie(response);
  }
}

export async function DELETE() {
  const response = NextResponse.json({ ok: true });
  return clearSessionCookie(response);
}

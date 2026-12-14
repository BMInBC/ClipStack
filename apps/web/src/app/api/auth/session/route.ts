import { NextResponse } from "next/server";
import {
  getAuthenticatedUser,
  SESSION_COOKIE_NAME,
  upsertUserFromFirebaseToken,
  verifyFirebaseIdToken,
} from "@/lib/auth";
import { getUserPlanAndCreditSummary } from "@/lib/workspace";

export async function GET(request: Request) {
  const user = await getAuthenticatedUser(request);
  if (!user) {
    return NextResponse.json({ user: null, planSummary: null });
  }
  const planSummary = await getUserPlanAndCreditSummary(user.id).catch(
    () => null,
  );
  return NextResponse.json({ user, planSummary });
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
    console.error("[POST /api/auth/session]", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Failed to verify Firebase session",
      },
      { status: 401 },
    );
  }
}

export async function DELETE() {
  const response = NextResponse.json({ ok: true });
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

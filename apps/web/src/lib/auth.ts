import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { isAdminEmail, type PlanTier } from "@clipstack/shared";
import {
  COLLECTIONS,
  newId,
  nowIso,
} from "@clipstack/shared/firestore";
import { db } from "@/lib/db";

export const SESSION_COOKIE_NAME = "clipstack_session";

const FIREBASE_JWKS_URL = new URL(
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com",
);

const firebaseJwks = createRemoteJWKSet(FIREBASE_JWKS_URL);

export interface VerifiedFirebaseToken {
  uid: string;
  email: string;
  name?: string;
  picture?: string;
}

export interface AuthenticatedUser {
  id: string;
  email: string;
  firebase_uid: string;
  plan_tier: PlanTier;
  extra_seats: number;
  monthly_sec_used: number;
  valid_infringement_count: number;
  repeat_infringer_flagged_at: string | null;
  suspended_at: string | null;
  suspension_reason: string | null;
}

function getFirebaseProjectId(): string {
  const projectId =
    process.env.FIREBASE_PROJECT_ID ||
    process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
  if (!projectId) {
    throw new Error(
      "NEXT_PUBLIC_FIREBASE_PROJECT_ID is not configured on the server.",
    );
  }
  return projectId;
}

/**
 * Cryptographically verifies a Firebase Auth ID token (RS256 JWT) against
 * Google's public Secure Token JWKS endpoint.
 */
export async function verifyFirebaseIdToken(
  idToken: string,
): Promise<VerifiedFirebaseToken> {
  const projectId = getFirebaseProjectId();
  const { payload } = await jwtVerify(idToken, firebaseJwks, {
    issuer: `https://securetoken.google.com/${projectId}`,
    audience: projectId,
    algorithms: ["RS256"],
  });

  const uid = typeof payload.sub === "string" ? payload.sub.trim() : "";
  if (!uid) {
    throw new Error("Firebase ID token is missing a valid subject (uid).");
  }

  const rawEmail =
    typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  const email = rawEmail || `${uid}@firebase.local`;

  return {
    uid,
    email,
    name: typeof payload.name === "string" ? payload.name : undefined,
    picture: typeof payload.picture === "string" ? payload.picture : undefined,
  };
}

function docToAuthenticatedUser(id: string, d: Record<string, unknown>): AuthenticatedUser {
  return {
    id,
    email: String(d.email ?? ""),
    firebase_uid: String(d.firebase_uid ?? ""),
    plan_tier: (d.plan_tier as PlanTier) || "free",
    extra_seats: Number(d.extra_seats ?? 0) || 0,
    monthly_sec_used: Number(d.monthly_sec_used ?? 0) || 0,
    valid_infringement_count: Number(d.valid_infringement_count ?? 0) || 0,
    repeat_infringer_flagged_at:
      typeof d.repeat_infringer_flagged_at === "string"
        ? d.repeat_infringer_flagged_at
        : null,
    suspended_at: typeof d.suspended_at === "string" ? d.suspended_at : null,
    suspension_reason:
      typeof d.suspension_reason === "string" ? d.suspension_reason : null,
  };
}

export async function upsertUserFromFirebaseToken(
  token: VerifiedFirebaseToken,
): Promise<AuthenticatedUser> {
  const admin = isAdminEmail(token.email);
  const defaultPlan: PlanTier = admin ? "pro" : "free";
  const normalizedEmail = token.email.trim().toLowerCase();

  const byUid = await db
    .collection(COLLECTIONS.users)
    .where("firebase_uid", "==", token.uid)
    .limit(1)
    .get();

  if (!byUid.empty) {
    const doc = byUid.docs[0]!;
    const data = doc.data() as Record<string, unknown>;
    if (admin && data.plan_tier !== "pro") {
      await doc.ref.update({ plan_tier: "pro" });
      data.plan_tier = "pro";
    }
    return docToAuthenticatedUser(doc.id, data);
  }

  const byEmail = await db
    .collection(COLLECTIONS.users)
    .where("email", "==", normalizedEmail)
    .limit(1)
    .get();

  if (!byEmail.empty) {
    const doc = byEmail.docs[0]!;
    const data = doc.data() as Record<string, unknown>;
    const patch: Record<string, unknown> = { firebase_uid: token.uid };
    if (admin) patch.plan_tier = "pro";
    await doc.ref.update(patch);
    return docToAuthenticatedUser(doc.id, { ...data, ...patch });
  }

  const id = newId();
  const userDoc = {
    id,
    email: normalizedEmail,
    firebase_uid: token.uid,
    plan_tier: defaultPlan,
    extra_seats: 0,
    monthly_sec_used: 0,
    paystack_customer_code: null,
    paystack_subscription_code: null,
    paystack_email_token: null,
    bachs_customer_id: null,
    bachs_subscription_id: null,
    subscription_status: "inactive",
    current_period_end: null,
    valid_infringement_count: 0,
    repeat_infringer_flagged_at: null,
    suspended_at: null,
    suspension_reason: null,
    brand_kit: {
      fontName: "Inter",
      fontSize: 64,
      primaryHex: "#C8F542",
      secondaryHex: "#FFFFFF",
      outlineHex: "#000000",
      marginV: 340,
      wordsPerLine: 4,
      voiceSamples: [],
    },
    created_at: nowIso(),
  };

  await db.collection(COLLECTIONS.users).doc(id).set(userDoc);
  return docToAuthenticatedUser(id, userDoc);
}

async function extractIdToken(request?: Request): Promise<string | null> {
  if (request) {
    const authHeader = request.headers.get("authorization");
    if (authHeader?.toLowerCase().startsWith("bearer ")) {
      const token = authHeader.slice(7).trim();
      if (token) return token;
    }
  }

  const cookieStore = await cookies();
  const cookieToken = cookieStore.get(SESSION_COOKIE_NAME)?.value?.trim();
  return cookieToken || null;
}

function safeErrorCode(err: unknown): string {
  if (err && typeof err === "object" && "code" in err) {
    return String((err as { code?: unknown }).code);
  }
  return err instanceof Error ? err.name : "unknown";
}

export type SessionLookupResult =
  | { status: "ok"; user: AuthenticatedUser }
  | { status: "unauthenticated" }
  | { status: "unavailable"; code: string };

/**
 * Verifies the Firebase ID token strictly, then loads/upserts the user in Postgres.
 * Distinguishes invalid/missing tokens (`unauthenticated` -> 401) from database
 * outages (`unavailable` -> 503) so DB errors never masquerade as signed-out sessions.
 */
export async function resolveAuthenticatedSession(
  request?: Request,
): Promise<SessionLookupResult> {
  const token = await extractIdToken(request);
  if (!token) return { status: "unauthenticated" };

  let verified: VerifiedFirebaseToken;
  try {
    verified = await verifyFirebaseIdToken(token);
  } catch (err) {
    const code = safeErrorCode(err);
    // Log only non-secret error classification — never log the token or full payload.
    console.warn(`[auth] session token verification failed (${code})`);
    return { status: "unauthenticated" };
  }

  try {
    const user = await upsertUserFromFirebaseToken(verified);
    return { status: "ok", user };
  } catch (err) {
    const code = safeErrorCode(err);
    console.error(`[auth] user lookup failed (${code})`);
    return { status: "unavailable", code };
  }
}

export async function getAuthenticatedUser(
  request?: Request,
): Promise<AuthenticatedUser | null> {
  const res = await resolveAuthenticatedSession(request);
  return res.status === "ok" ? res.user : null;
}

export type RequireAuthResult =
  | { user: AuthenticatedUser; response: null }
  | { user: null; response: NextResponse };

export async function requireAuthenticatedUser(
  request?: Request,
  options?: { allowSuspended?: boolean },
): Promise<RequireAuthResult> {
  const session = await resolveAuthenticatedSession(request);
  if (session.status === "unavailable") {
    return {
      user: null,
      response: NextResponse.json(
        {
          error:
            "Account service is temporarily unavailable. Please try again in a moment.",
          code: "SERVICE_UNAVAILABLE",
        },
        { status: 503 },
      ),
    };
  }
  if (session.status === "unauthenticated") {
    return {
      user: null,
      response: NextResponse.json(
        { error: "Authentication required. Please sign in to continue." },
        { status: 401 },
      ),
    };
  }
  const user = session.user;
  if (
    user.suspended_at &&
    !options?.allowSuspended &&
    !isAdminEmail(user.email)
  ) {
    return {
      user: null,
      response: NextResponse.json(
        {
          error:
            user.suspension_reason ||
            "Your account has been suspended due to repeated rights policy violations.",
          code: "ACCOUNT_SUSPENDED",
        },
        { status: 403 },
      ),
    };
  }
  return { user, response: null };
}

export async function requireAdminUser(
  request?: Request,
): Promise<RequireAuthResult> {
  const auth = await requireAuthenticatedUser(request);
  if (auth.response) return auth;
  if (!isAdminEmail(auth.user.email)) {
    return {
      user: null,
      response: NextResponse.json(
        { error: "Admin permissions required for this action." },
        { status: 403 },
      ),
    };
  }
  return auth;
}

"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { usePathname, useRouter } from "next/navigation";
import {
  createUserWithEmailAndPassword,
  getRedirectResult,
  onIdTokenChanged,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  signOut as firebaseSignOut,
  type User,
} from "firebase/auth";
import type { PlanTier } from "@clipstack/shared";
import {
  getFirebaseAuth,
  googleAuthProvider,
  initFirebaseAnalytics,
} from "@/lib/firebase-client";

export interface ClipStackUserProfile {
  id: string;
  email: string;
  firebase_uid: string;
  plan_tier: PlanTier;
  extra_seats: number;
  monthly_sec_used: number;
  valid_infringement_count?: number;
  repeat_infringer_flagged_at?: string | null;
  suspended_at?: string | null;
  suspension_reason?: string | null;
}

export interface ClientPlanSummary {
  planTier: PlanTier;
  monthlyCreditsTotal: number;
  usedCreditsThisMonth: number;
  remainingCredits: number;
  seatCap: number;
  team: { id: string; name: string; role: string } | null;
}

interface AuthContextValue {
  firebaseUser: User | null;
  profile: ClipStackUserProfile | null;
  planSummary: ClientPlanSummary | null;
  refreshSession: () => Promise<boolean>;
  loading: boolean;
  authError: string | null;
  clearAuthError: () => void;
  signInWithGoogle: () => Promise<boolean>;
  signInWithGoogleRedirect: () => Promise<void>;
  signInWithEmail: (email: string, password: string) => Promise<void>;
  signUpWithEmail: (email: string, password: string) => Promise<void>;
  signOut: (opts?: { redirectNext?: string }) => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const GOOGLE_REDIRECT_FLAG = "clipstack_google_redirect_pending";
const PROTECTED_PREFIXES = ["/dashboard", "/settings", "/projects", "/team", "/billing", "/admin"];

function extractAuthErrorCode(err: unknown): string | undefined {
  const direct = (err as { code?: unknown })?.code;
  if (typeof direct === "string" && direct.length > 0) return direct;
  if (err instanceof Error) {
    return err.message.match(/\((auth\/[^)]+)\)/)?.[1];
  }
  return undefined;
}

function formatRedirectAuthError(err: unknown): string {
  const code = extractAuthErrorCode(err);
  switch (code) {
    case "auth/unauthorized-domain":
      return "This domain is not authorized in Firebase Console (Authentication → Settings → Authorized domains).";
    case "auth/operation-not-allowed":
      return "Google sign-in is not enabled yet in Firebase Console (Authentication → Sign-in method).";
    case "auth/account-exists-with-different-credential":
      return "An account already exists with this email using a different sign-in method.";
    case "auth/network-request-failed":
      return "Network error while contacting Google sign-in. Check your connection and try again.";
    case "auth/popup-blocked":
      return "Your browser blocked the Google sign-in popup. Allow popups for this site and try again, or sign in with email below.";
    default:
      return err instanceof Error ? err.message : "Google sign-in failed.";
  }
}

function isProtectedPath(pathname: string): boolean {
  return PROTECTED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

class SessionSyncError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "SessionSyncError";
    this.status = status;
  }
}

const INVALID_FIREBASE_AUTH_CODES = new Set([
  "auth/user-token-expired",
  "auth/invalid-user-token",
  "auth/user-disabled",
  "auth/user-not-found",
  "auth/session-cookie-expired",
  "auth/session-cookie-revoked",
]);

function isInvalidSessionError(err: unknown): boolean {
  if (err instanceof SessionSyncError) {
    return err.status === 401 || err.status === 403;
  }
  const code = extractAuthErrorCode(err);
  return Boolean(code && INVALID_FIREBASE_AUTH_CODES.has(code));
}

function getCurrentReturnPath(fallbackPathname: string): string {
  if (typeof window !== "undefined") {
    return `${window.location.pathname}${window.location.search}`;
  }
  return fallbackPathname;
}

async function syncServerSession(
  user: User,
  forceRefresh = false,
): Promise<{
  user: ClipStackUserProfile | null;
  planSummary: ClientPlanSummary | null;
}> {
  const idToken = await user.getIdToken(forceRefresh);
  const res = await fetch("/api/auth/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ idToken }),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new SessionSyncError(
      res.status,
      data.error || "Failed to establish backend session",
    );
  }
  const data = (await res.json()) as {
    user: ClipStackUserProfile | null;
    planSummary?: ClientPlanSummary | null;
  };
  return {
    user: data.user ?? null,
    planSummary: data.planSummary ?? null,
  };
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  const router = useRouter();

  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<ClipStackUserProfile | null>(null);
  const [planSummary, setPlanSummary] = useState<ClientPlanSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const inFlightSyncRef = useRef<
    Promise<{
      user: ClipStackUserProfile | null;
      planSummary: ClientPlanSummary | null;
    }> | null
  >(null);
  const lastSyncSuccessAtRef = useRef<number>(0);

  const performServerSync = useCallback(
    async (user: User, forceRefresh = false) => {
      if (inFlightSyncRef.current) {
        return inFlightSyncRef.current;
      }
      const promise = syncServerSession(user, forceRefresh)
        .then((res) => {
          lastSyncSuccessAtRef.current = Date.now();
          return res;
        })
        .finally(() => {
          inFlightSyncRef.current = null;
        });
      inFlightSyncRef.current = promise;
      return promise;
    },
    [],
  );

  const clearAuthError = useCallback(() => {
    setAuthError(null);
  }, []);

  const clearInvalidSessionAndRedirect = useCallback(
    async (redirectToLogin: boolean, explicitNext?: string) => {
      const auth = getFirebaseAuth();
      await firebaseSignOut(auth).catch(() => {});
      await fetch("/api/auth/session", { method: "DELETE" }).catch(() => {});
      lastSyncSuccessAtRef.current = 0;
      setFirebaseUser(null);
      setProfile(null);
      setPlanSummary(null);
      const currentPath = pathnameRef.current;
      if (redirectToLogin && !currentPath.startsWith("/login")) {
        const nextPath = explicitNext || getCurrentReturnPath(currentPath);
        const safeNext =
          nextPath.startsWith("/") &&
          !nextPath.startsWith("//") &&
          !nextPath.startsWith("/login")
            ? nextPath
            : "/dashboard";
        router.replace(`/login?next=${encodeURIComponent(safeNext)}`);
      }
    },
    [router],
  );

  const refreshSession = useCallback(async (): Promise<boolean> => {
    const auth = getFirebaseAuth();
    const current = auth.currentUser;
    if (current) {
      try {
        const synced = await performServerSync(current, true);
        if (synced.user) {
          setProfile(synced.user);
          setPlanSummary(synced.planSummary);
          return true;
        }
        await clearInvalidSessionAndRedirect(isProtectedPath(pathnameRef.current));
        return false;
      } catch (err) {
        console.warn(
          "[AuthProvider] forced session refresh failed:",
          err instanceof Error ? err.name : "unknown",
        );
        if (isInvalidSessionError(err)) {
          await clearInvalidSessionAndRedirect(isProtectedPath(pathnameRef.current));
        }
        return false;
      }
    }
    try {
      const res = await fetch("/api/auth/session", { cache: "no-store" });
      if (res.ok) {
        const data = (await res.json()) as {
          user?: ClipStackUserProfile | null;
          planSummary?: ClientPlanSummary | null;
        };
        if (data.user) {
          setProfile(data.user);
          if (data.planSummary) setPlanSummary(data.planSummary);
          return true;
        }
      }
      if (res.status === 401 || res.status === 403 || res.ok) {
        await clearInvalidSessionAndRedirect(isProtectedPath(pathnameRef.current));
      }
      return false;
    } catch {
      return false;
    }
  }, [clearInvalidSessionAndRedirect, performServerSync]);

  useEffect(() => {
    void initFirebaseAnalytics();
    const auth = getFirebaseAuth();
    let active = true;

    let hadPendingRedirect = false;
    try {
      hadPendingRedirect =
        typeof window !== "undefined" &&
        window.sessionStorage.getItem(GOOGLE_REDIRECT_FLAG) === "1";
    } catch {
      hadPendingRedirect = false;
    }

    const clearRedirectFlag = () => {
      try {
        if (typeof window !== "undefined") {
          window.sessionStorage.removeItem(GOOGLE_REDIRECT_FLAG);
        }
      } catch {
        // Ignore restricted sessionStorage errors.
      }
    };

    void getRedirectResult(auth)
      .then(async (result) => {
        if (!active) return;
        if (result?.user) {
          clearRedirectFlag();
          setAuthError(null);
          try {
            const synced = await syncServerSession(result.user);
            if (!active) return;
            setFirebaseUser(result.user);
            setProfile(synced.user);
            setPlanSummary(synced.planSummary);
          } catch (err) {
            console.error("[AuthProvider] redirect session sync failed:", err);
            if (active) setAuthError(formatRedirectAuthError(err));
          }
          return;
        }
        if (hadPendingRedirect) {
          clearRedirectFlag();
          if (!auth.currentUser) {
            setAuthError(
              "Google sign-in redirect was blocked by browser privacy/cookie settings. Please allow popups for this site (click the popup icon in your browser's address bar) and try again, or sign in with email and password.",
            );
          }
        }
      })
      .catch((err) => {
        clearRedirectFlag();
        console.error("[AuthProvider] redirect sign-in failed:", err);
        if (active) {
          setAuthError(formatRedirectAuthError(err));
        }
      });

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const auth = getFirebaseAuth();
    let active = true;

    const unsubscribe = onIdTokenChanged(auth, async (user) => {
      if (!active) return;

      if (user) {
        setFirebaseUser(user);
        try {
          let synced: {
            user: ClipStackUserProfile | null;
            planSummary: ClientPlanSummary | null;
          };
          try {
            synced = await performServerSync(user, false);
          } catch (firstErr) {
            if (isInvalidSessionError(firstErr)) {
              // Cached ID token may have just expired while the tab was idle; force-refresh once.
              synced = await performServerSync(user, true);
            } else {
              throw firstErr;
            }
          }
          if (active) {
            setProfile(synced.user);
            setPlanSummary(synced.planSummary);
          }
        } catch (err) {
          console.warn(
            "[AuthProvider] session sync failed:",
            err instanceof Error ? err.name : "unknown",
          );
          if (active && isInvalidSessionError(err)) {
            await clearInvalidSessionAndRedirect(isProtectedPath(pathnameRef.current));
          }
        } finally {
          if (active) setLoading(false);
        }
      } else {
        lastSyncSuccessAtRef.current = 0;
        setFirebaseUser(null);
        setProfile(null);
        setPlanSummary(null);
        await fetch("/api/auth/session", { method: "DELETE" }).catch(() => {});
        if (active) setLoading(false);
      }
    });

    // Proactively refresh the Firebase ID token + server cookie every 45 minutes
    // and when returning to a backgrounded tab (throttled so popup close / tab switches
    // never stampede /api/auth/session).
    const refreshCookie = () => {
      const current = auth.currentUser;
      if (!current) return;
      if (pathnameRef.current.startsWith("/login")) return;
      if (Date.now() - lastSyncSuccessAtRef.current < 60_000) return;
      void performServerSync(current, true)
        .then((synced) => {
          if (!active) return;
          if (synced.user) setProfile(synced.user);
          if (synced.planSummary) setPlanSummary(synced.planSummary);
        })
        .catch((err) => {
          if (active && isInvalidSessionError(err)) {
            void clearInvalidSessionAndRedirect(isProtectedPath(pathnameRef.current));
          }
        });
    };

    const refreshInterval = setInterval(refreshCookie, 45 * 60 * 1000);
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        refreshCookie();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      active = false;
      unsubscribe();
      clearInterval(refreshInterval);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [clearInvalidSessionAndRedirect, performServerSync]);

  const protectedRoute = isProtectedPath(pathname);

  useEffect(() => {
    if (!loading && protectedRoute && !firebaseUser) {
      const nextParam = encodeURIComponent(getCurrentReturnPath(pathname));
      router.replace(`/login?next=${nextParam}`);
    }
  }, [loading, protectedRoute, firebaseUser, pathname, router]);

  const signInWithGoogleRedirect = useCallback(async (): Promise<void> => {
    const auth = getFirebaseAuth();
    setAuthError(null);
    try {
      if (typeof window !== "undefined") {
        window.sessionStorage.setItem(GOOGLE_REDIRECT_FLAG, "1");
      }
    } catch {
      // Ignore restricted sessionStorage errors.
    }
    await signInWithRedirect(auth, googleAuthProvider);
  }, []);

  const signInWithGoogle = useCallback(async (): Promise<boolean> => {
    const auth = getFirebaseAuth();
    setAuthError(null);
    let user: User;
    try {
      const cred = await signInWithPopup(auth, googleAuthProvider);
      user = cred.user;
    } catch (err) {
      const code = extractAuthErrorCode(err);
      if (
        code === "auth/popup-blocked" ||
        code === "auth/operation-not-supported-in-this-environment"
      ) {
        await signInWithGoogleRedirect();
        return false;
      }
      if (code === "auth/cancelled-popup-request") {
        return false;
      }
      throw err;
    }
    try {
      if (typeof window !== "undefined") {
        window.sessionStorage.removeItem(GOOGLE_REDIRECT_FLAG);
      }
    } catch {
      // Ignore restricted sessionStorage errors.
    }
    const synced = await performServerSync(user);
    setFirebaseUser(user);
    setProfile(synced.user);
    setPlanSummary(synced.planSummary);
    return true;
  }, [performServerSync, signInWithGoogleRedirect]);

  const signInWithEmail = useCallback(async (email: string, password: string) => {
    const auth = getFirebaseAuth();
    const cred = await signInWithEmailAndPassword(auth, email, password);
    const synced = await performServerSync(cred.user);
    setFirebaseUser(cred.user);
    setProfile(synced.user);
    setPlanSummary(synced.planSummary);
  }, [performServerSync]);

  const signUpWithEmail = useCallback(async (email: string, password: string) => {
    const auth = getFirebaseAuth();
    const cred = await createUserWithEmailAndPassword(auth, email, password);
    const synced = await performServerSync(cred.user);
    setFirebaseUser(cred.user);
    setProfile(synced.user);
    setPlanSummary(synced.planSummary);
  }, [performServerSync]);

  const signOut = useCallback(
    async (opts?: { redirectNext?: string }) => {
      const auth = getFirebaseAuth();
      await firebaseSignOut(auth).catch(() => {});
      await fetch("/api/auth/session", { method: "DELETE" }).catch(() => {});
      setFirebaseUser(null);
      setProfile(null);
      setPlanSummary(null);
      const next = opts?.redirectNext;
      if (next && next.startsWith("/") && !next.startsWith("//")) {
        router.replace(`/login?next=${encodeURIComponent(next)}`);
        return;
      }
      router.push("/login");
    },
    [router],
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      firebaseUser,
      profile,
      planSummary,
      refreshSession,
      loading,
      authError,
      clearAuthError,
      signInWithGoogle,
      signInWithGoogleRedirect,
      signInWithEmail,
      signUpWithEmail,
      signOut,
    }),
    [
      firebaseUser,
      profile,
      planSummary,
      refreshSession,
      loading,
      authError,
      clearAuthError,
      signInWithGoogle,
      signInWithGoogleRedirect,
      signInWithEmail,
      signUpWithEmail,
      signOut,
    ],
  );

  const shouldHoldProtectedRender =
    protectedRoute && (loading || !firebaseUser);

  return (
    <AuthContext.Provider value={value}>
      {shouldHoldProtectedRender ? (
        <div className="flex min-h-screen items-center justify-center bg-[#ececea]">
          <div className="flex flex-col items-center gap-3 text-center">
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-black/15 border-t-[#f2503f]" />
            <p className="text-sm font-medium text-[#6f6f6d]">
              {loading ? "Checking your session..." : "Redirecting to sign in..."}
            </p>
          </div>
        </div>
      ) : (
        children
      )}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used inside <AuthProvider>");
  }
  return ctx;
}

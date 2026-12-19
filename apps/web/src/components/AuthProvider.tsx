"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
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
  refreshSession: () => Promise<void>;
  loading: boolean;
  signInWithGoogle: () => Promise<boolean>;
  signInWithEmail: (email: string, password: string) => Promise<void>;
  signUpWithEmail: (email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const PROTECTED_PREFIXES = ["/dashboard", "/settings", "/projects", "/team", "/billing", "/admin"];

function isProtectedPath(pathname: string): boolean {
  return PROTECTED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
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
    throw new Error(data.error || "Failed to establish backend session");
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
  const router = useRouter();

  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<ClipStackUserProfile | null>(null);
  const [planSummary, setPlanSummary] = useState<ClientPlanSummary | null>(null);
  const [loading, setLoading] = useState(true);

  const refreshSession = useCallback(async () => {
    const auth = getFirebaseAuth();
    const current = auth.currentUser;
    if (current) {
      try {
        const synced = await syncServerSession(current, true);
        if (synced.user) setProfile(synced.user);
        if (synced.planSummary) setPlanSummary(synced.planSummary);
        return;
      } catch (err) {
        console.error("[AuthProvider] forced session refresh failed:", err);
      }
    }
    const res = await fetch("/api/auth/session", { cache: "no-store" });
    if (res.ok) {
      const data = (await res.json()) as {
        user?: ClipStackUserProfile | null;
        planSummary?: ClientPlanSummary | null;
      };
      if (data.user) setProfile(data.user);
      if (data.planSummary) setPlanSummary(data.planSummary);
    }
  }, []);

  useEffect(() => {
    void initFirebaseAnalytics();
    void getRedirectResult(getFirebaseAuth()).catch((err) => {
      console.error("[AuthProvider] redirect sign-in failed:", err);
    });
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
            synced = await syncServerSession(user, false);
          } catch {
            // Cached ID token may have just expired while the tab was idle; force-refresh once.
            synced = await syncServerSession(user, true);
          }
          if (active) {
            setProfile(synced.user);
            setPlanSummary(synced.planSummary);
          }
        } catch (err) {
          console.error("[AuthProvider] session sync failed:", err);
        } finally {
          if (active) setLoading(false);
        }
      } else {
        setFirebaseUser(null);
        setProfile(null);
        setPlanSummary(null);
        await fetch("/api/auth/session", { method: "DELETE" }).catch(() => {});
        if (active) setLoading(false);
      }
    });

    // Proactively refresh the Firebase ID token + server cookie every 45 minutes
    // and whenever the user returns to a backgrounded tab.
    const refreshCookie = () => {
      const current = auth.currentUser;
      if (!current) return;
      void syncServerSession(current, true)
        .then((synced) => {
          if (!active) return;
          if (synced.user) setProfile(synced.user);
          if (synced.planSummary) setPlanSummary(synced.planSummary);
        })
        .catch(() => {});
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
  }, []);

  const protectedRoute = isProtectedPath(pathname);

  useEffect(() => {
    if (!loading && protectedRoute && !firebaseUser) {
      const nextParam = encodeURIComponent(pathname);
      router.replace(`/login?next=${nextParam}`);
    }
  }, [loading, protectedRoute, firebaseUser, pathname, router]);

  const signInWithGoogle = useCallback(async (): Promise<boolean> => {
    const auth = getFirebaseAuth();
    let user: User;
    try {
      const cred = await signInWithPopup(auth, googleAuthProvider);
      user = cred.user;
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (
        code === "auth/popup-blocked" ||
        code === "auth/operation-not-supported-in-this-environment"
      ) {
        await signInWithRedirect(auth, googleAuthProvider);
        return false;
      }
      throw err;
    }
    const synced = await syncServerSession(user);
    setFirebaseUser(user);
    setProfile(synced.user);
    setPlanSummary(synced.planSummary);
    return true;
  }, []);

  const signInWithEmail = useCallback(async (email: string, password: string) => {
    const auth = getFirebaseAuth();
    const cred = await signInWithEmailAndPassword(auth, email, password);
    const synced = await syncServerSession(cred.user);
    setFirebaseUser(cred.user);
    setProfile(synced.user);
    setPlanSummary(synced.planSummary);
  }, []);

  const signUpWithEmail = useCallback(async (email: string, password: string) => {
    const auth = getFirebaseAuth();
    const cred = await createUserWithEmailAndPassword(auth, email, password);
    const synced = await syncServerSession(cred.user);
    setFirebaseUser(cred.user);
    setProfile(synced.user);
    setPlanSummary(synced.planSummary);
  }, []);

  const signOut = useCallback(async () => {
    const auth = getFirebaseAuth();
    await firebaseSignOut(auth);
    await fetch("/api/auth/session", { method: "DELETE" }).catch(() => {});
    setFirebaseUser(null);
    setProfile(null);
    setPlanSummary(null);
    router.push("/login");
  }, [router]);

  const value = useMemo<AuthContextValue>(
    () => ({
      firebaseUser,
      profile,
      planSummary,
      refreshSession,
      loading,
      signInWithGoogle,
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
      signInWithGoogle,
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

"use client";

import { Suspense, useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Icon } from "@iconify/react";
import { LogoMark } from "@/components/LogoMark";
import { useAuth } from "@/components/AuthProvider";

function formatFirebaseError(err: unknown): string {
  const directCode = (err as { code?: unknown })?.code;
  const code =
    typeof directCode === "string" && directCode.length > 0
      ? directCode
      : err instanceof Error
        ? err.message.match(/\((auth\/[^)]+)\)/)?.[1]
        : undefined;
  switch (code) {
    case "auth/invalid-credential":
    case "auth/wrong-password":
    case "auth/user-not-found":
      return "Invalid email or password.";
    case "auth/email-already-in-use":
      return "An account with this email already exists. Try signing in instead.";
    case "auth/weak-password":
      return "Password should be at least 6 characters.";
    case "auth/invalid-email":
      return "Please enter a valid email address.";
    case "auth/popup-closed-by-user":
      return "Google sign-in popup closed before completing. Try again or use redirect sign-in below.";
    case "auth/popup-blocked":
      return "Your browser blocked the Google sign-in popup. Allow popups for this site and try again, or sign in with email below.";
    case "auth/cancelled-popup-request":
      return "Sign-in popup was cancelled. Please click Continue with Google once to try again.";
    case "auth/unauthorized-domain":
      return "This domain is not authorized in Firebase Console (Authentication → Settings → Authorized domains).";
    case "auth/account-exists-with-different-credential":
      return "An account already exists with this email using a different sign-in method.";
    case "auth/network-request-failed":
      return "Network error while contacting Google sign-in. Check your connection and try again.";
    case "auth/operation-not-allowed":
      return "This sign-in method is not enabled yet in your Firebase Console (Authentication → Sign-in method).";
    default:
      return err instanceof Error ? err.message : "Authentication failed.";
  }
}

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const rawNextPath = searchParams.get("next") || "/dashboard";
  const safeNextPath =
    rawNextPath.startsWith("/") &&
    !rawNextPath.startsWith("//") &&
    !rawNextPath.startsWith("/login")
      ? rawNextPath
      : "/dashboard";

  const {
    firebaseUser,
    loading,
    authError,
    clearAuthError,
    signInWithGoogle,
    signInWithGoogleRedirect,
    signInWithEmail,
    signUpWithEmail,
  } = useAuth();

  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [redirectingGoogle, setRedirectingGoogle] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const displayedError = errorMsg || authError;

  useEffect(() => {
    if (!loading && firebaseUser) {
      router.replace(safeNextPath);
    }
  }, [loading, firebaseUser, router, safeNextPath]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setErrorMsg(null);
    clearAuthError();
    setSubmitting(true);
    try {
      if (mode === "signin") {
        await signInWithEmail(email.trim(), password);
      } else {
        await signUpWithEmail(email.trim(), password);
      }
      router.replace(safeNextPath);
    } catch (err) {
      setErrorMsg(formatFirebaseError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleGoogle = async () => {
    if (submitting) return;
    setErrorMsg(null);
    clearAuthError();
    setSubmitting(true);
    let startedRedirect = false;
    try {
      const signedIn = await signInWithGoogle();
      if (signedIn) {
        router.replace(safeNextPath);
      } else {
        startedRedirect = true;
        setRedirectingGoogle(true);
      }
    } catch (err) {
      setRedirectingGoogle(false);
      setErrorMsg(formatFirebaseError(err));
    } finally {
      if (!startedRedirect) {
        setSubmitting(false);
      }
    }
  };

  const handleGoogleRedirect = async () => {
    if (submitting) return;
    setErrorMsg(null);
    clearAuthError();
    setSubmitting(true);
    setRedirectingGoogle(true);
    try {
      await signInWithGoogleRedirect();
    } catch (err) {
      setRedirectingGoogle(false);
      setSubmitting(false);
      setErrorMsg(formatFirebaseError(err));
    }
  };

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-[#ececea] px-4 py-12 text-[#111111]">
      <div className="mb-8">
        <LogoMark href="/" heightClass="h-8 sm:h-9" />
      </div>

      <div className="glass-card w-full max-w-md rounded-[28px] p-8">
        <div className="text-center">
          <p className="font-script text-[18px]">
            {mode === "signin" ? "( welcome back )" : "( create workspace )"}
          </p>
          <h1 className="mt-1 text-2xl font-medium tracking-[-0.03em] text-[#111111]">
            {mode === "signin" ? "Sign in to ClipStack" : "Create your account"}
          </h1>
          <p className="mt-1.5 text-sm text-[#6f6f6d]">
            {mode === "signin"
              ? "Sign in to manage your videos, clips, and brand kit."
              : "Start turning long videos into publish-ready clips."}
          </p>
        </div>

        <button
          type="button"
          onClick={() => void handleGoogle()}
          disabled={submitting}
          className="mt-6 flex w-full items-center justify-center gap-2.5 rounded-full border border-black/10 bg-[#ececea]/60 px-4 py-3 text-sm font-medium text-[#111111] transition hover:border-[#f2503f]/40 hover:bg-white disabled:opacity-60"
        >
          <Icon icon="logos:google-icon" className="h-4 w-4" />
          <span>
            {redirectingGoogle ? "Redirecting to Google..." : "Continue with Google"}
          </span>
        </button>
        {!redirectingGoogle && (
          <p className="mt-2 text-center text-[11px] text-[#6f6f6d]">
            Popup blocked or closing?{" "}
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleGoogleRedirect()}
              className="font-medium text-[#f2503f] underline underline-offset-2 hover:opacity-80 disabled:opacity-50"
            >
              Sign in via redirect →
            </button>
          </p>
        )}

        <div className="my-6 flex items-center gap-3">
          <span className="h-px flex-1 bg-black/10" />
          <span className="font-mono-tech text-[10px] font-medium uppercase tracking-wider text-[#9a9a98]">
            or email
          </span>
          <span className="h-px flex-1 bg-black/10" />
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <div>
            <label
              htmlFor="email"
              className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-[#6f6f6d]"
            >
              Email
            </label>
            <input
              id="email"
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              disabled={submitting}
              className="mt-1.5 w-full rounded-xl border border-black/10 bg-[#ececea]/50 px-4 py-2.5 text-sm text-[#111111] placeholder:text-[#9a9a98] focus:border-[#f2503f] focus:bg-white focus:outline-none"
            />
          </div>

          <div>
            <label
              htmlFor="password"
              className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-[#6f6f6d]"
            >
              Password
            </label>
            <input
              id="password"
              type="password"
              required
              minLength={6}
              autoComplete={mode === "signin" ? "current-password" : "new-password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              disabled={submitting}
              className="mt-1.5 w-full rounded-xl border border-black/10 bg-[#ececea]/50 px-4 py-2.5 text-sm text-[#111111] placeholder:text-[#9a9a98] focus:border-[#f2503f] focus:bg-white focus:outline-none"
            />
          </div>

          {displayedError && (
            <div className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
              <Icon
                icon="solar:danger-triangle-linear"
                className="mt-0.5 h-4 w-4 shrink-0"
              />
              <span>{displayedError}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="btn-dark flex w-full items-center justify-center gap-2 rounded-full px-4 py-3 text-sm font-medium disabled:opacity-60"
          >
            {submitting && (
              <Icon
                icon="solar:refresh-linear"
                className="h-4 w-4 animate-spin"
              />
            )}
            <span>{mode === "signin" ? "Sign In" : "Create Account"}</span>
          </button>
        </form>

        <div className="mt-6 text-center text-xs text-[#6f6f6d]">
          {mode === "signin" ? (
            <>
              Don&apos;t have an account?{" "}
              <button
                type="button"
                onClick={() => {
                  setMode("signup");
                  setErrorMsg(null);
                  clearAuthError();
                }}
                className="font-semibold text-[#f2503f] hover:underline"
              >
                Sign up
              </button>
            </>
          ) : (
            <>
              Already have an account?{" "}
              <button
                type="button"
                onClick={() => {
                  setMode("signin");
                  setErrorMsg(null);
                  clearAuthError();
                }}
                className="font-semibold text-[#f2503f] hover:underline"
              >
                Sign in
              </button>
            </>
          )}
        </div>
      </div>

      <Link
        href="/"
        className="mt-6 inline-flex items-center gap-1.5 text-xs font-medium text-[#6f6f6d] hover:text-[#111111]"
      >
        <Icon icon="solar:arrow-left-linear" className="h-3.5 w-3.5" />
        Back to landing page
      </Link>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-[#ececea]">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-black/15 border-t-[#f2503f]" />
        </div>
      }
    >
      <LoginForm />
    </Suspense>
  );
}

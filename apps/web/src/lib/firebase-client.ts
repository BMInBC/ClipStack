"use client";

import { getApp, getApps, initializeApp, type FirebaseApp } from "firebase/app";
import { getAuth, GoogleAuthProvider, type Auth } from "firebase/auth";
import { getAnalytics, isSupported, type Analytics } from "firebase/analytics";

const firebaseConfig = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY,
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
  storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
  measurementId: process.env.NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID,
};

function resolveFirebaseAuthDomain(): string | undefined {
  const envAuthDomain = process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN;
  if (typeof window === "undefined") return envAuthDomain;

  if (window.location.protocol === "https:") {
    const currentHost = window.location.host;
    let configuredHost: string | null = null;
    const appUrl = process.env.NEXT_PUBLIC_APP_URL;
    if (appUrl) {
      try {
        configuredHost = new URL(appUrl).host;
      } catch {
        configuredHost = null;
      }
    }
    if (
      currentHost === "clip-stack-five.vercel.app" ||
      (configuredHost && currentHost === configuredHost)
    ) {
      return currentHost;
    }
  }
  return envAuthDomain;
}

let cachedApp: FirebaseApp | null = null;
let cachedAuth: Auth | null = null;
let cachedAnalytics: Analytics | null = null;

export function getFirebaseApp(): FirebaseApp {
  if (!cachedApp) {
    const config = {
      ...firebaseConfig,
      authDomain: resolveFirebaseAuthDomain(),
    };
    cachedApp = getApps().length > 0 ? getApp() : initializeApp(config);
  }
  return cachedApp;
}

export function getFirebaseAuth(): Auth {
  if (!cachedAuth) {
    cachedAuth = getAuth(getFirebaseApp());
  }
  return cachedAuth;
}

export const googleAuthProvider = new GoogleAuthProvider();
googleAuthProvider.setCustomParameters({ prompt: "select_account" });

export async function initFirebaseAnalytics(): Promise<Analytics | null> {
  if (typeof window === "undefined") return null;
  if (cachedAnalytics) return cachedAnalytics;
  try {
    const supported = await isSupported();
    if (!supported) return null;
    cachedAnalytics = getAnalytics(getFirebaseApp());
    return cachedAnalytics;
  } catch {
    return null;
  }
}

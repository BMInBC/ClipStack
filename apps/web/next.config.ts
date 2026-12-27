import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@clipstack/shared"],
  serverExternalPackages: ["firebase-admin", "ioredis", "bullmq"],
  async rewrites() {
    const projectId =
      process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ||
      process.env.FIREBASE_PROJECT_ID;
    const envAuthDomain = process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN;
    const upstreamHost =
      envAuthDomain && envAuthDomain.endsWith(".firebaseapp.com")
        ? envAuthDomain
        : projectId
          ? `${projectId}.firebaseapp.com`
          : null;

    if (!upstreamHost) return [];
    return [
      {
        source: "/__/auth/:path*",
        destination: `https://${upstreamHost}/__/auth/:path*`,
      },
      {
        source: "/__/firebase/init.json",
        destination: `https://${upstreamHost}/__/firebase/init.json`,
      },
    ];
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          {
            key: "Cross-Origin-Opener-Policy",
            value: "same-origin-allow-popups",
          },
        ],
      },
    ];
  },
};

export default nextConfig;

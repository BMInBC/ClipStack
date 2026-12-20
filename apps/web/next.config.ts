import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@clipstack/shared"],
  serverExternalPackages: ["pg", "ioredis", "bullmq"],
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

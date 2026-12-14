import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@clipstack/shared"],
  serverExternalPackages: ["pg", "ioredis", "bullmq"],
};

export default nextConfig;

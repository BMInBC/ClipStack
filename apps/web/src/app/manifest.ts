import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "ClipStack",
    short_name: "ClipStack",
    description:
      "Turn long videos into clean-boundary single clips and stitched remixes.",
    start_url: "/dashboard",
    display: "standalone",
    background_color: "#ececea",
    theme_color: "#111111",
    icons: [
      {
        src: "/clipstack-icon.svg",
        sizes: "any",
        type: "image/svg+xml",
        purpose: "any",
      },
      {
        src: "/icon-192.png",
        sizes: "192x192",
        type: "image/png",
      },
      {
        src: "/icon-512.png",
        sizes: "512x512",
        type: "image/png",
      },
    ],
  };
}

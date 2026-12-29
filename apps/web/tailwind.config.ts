import type { Config } from "tailwindcss";

const config: Config = {
  darkMode: ["class", '[data-theme="dark"]'],
  content: ["./src/**/*.{js,ts,jsx,tsx,mdx}"],
  theme: {
    extend: {
      colors: {
        canvas: "#ececea",
        "stone-soft": "#e3e3e1",
        ink: "#111111",
        mute: "#9a9a98",
        body: "#6f6f6d",
        coral: "#f2503f",
        night: "#0b0a0c",
        "surface-page": "var(--surface-page)",
        "surface-card": "var(--surface-card)",
        "surface-raised": "var(--surface-raised)",
        "surface-border": "var(--surface-border)",
        "text-main": "var(--text-main)",
        "text-muted": "var(--text-muted)",
        accent: "var(--accent)",
      },
      fontFamily: {
        sans: ["var(--font-urbanist)", "system-ui", "sans-serif"],
        display: ["var(--font-urbanist)", "system-ui", "sans-serif"],
        script: ["var(--font-caveat)", "cursive"],
        mono: ["var(--font-mono)", "ui-monospace", "monospace"],
      },
      boxShadow: {
        card: "0 20px 40px rgba(0, 0, 0, 0.06)",
        dark: "0 10px 24px rgba(0, 0, 0, 0.18)",
        coral: "0 10px 22px rgba(242, 80, 63, 0.35)",
      },
    },
  },
  plugins: [],
};

export default config;

"use client";

import { Icon } from "@iconify/react";
import { useTheme } from "./ThemeProvider";

interface ThemeToggleProps {
  compact?: boolean;
  className?: string;
}

export function ThemeToggle({
  className = "",
}: ThemeToggleProps) {
  const { theme, mounted, toggleTheme } = useTheme();
  const isDark = mounted && theme === "dark";

  return (
    <button
      type="button"
      onClick={toggleTheme}
      aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
      title={isDark ? "Switch to light mode" : "Switch to dark mode"}
      className={`theme-toggle inline-flex h-8 w-8 items-center justify-center rounded-full border border-black/10 bg-white text-[#111111] transition hover:border-[#f2503f]/50 ${className}`}
    >
      <Icon
        icon={isDark ? "solar:sun-2-linear" : "solar:moon-linear"}
        className="h-4 w-4 text-[#f2503f]"
      />
    </button>
  );
}

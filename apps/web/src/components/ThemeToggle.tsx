"use client";

import { Icon } from "@iconify/react";
import { useTheme } from "./ThemeProvider";

interface ThemeToggleProps {
  compact?: boolean;
  className?: string;
}

export function ThemeToggle({
  compact = false,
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
      className={`theme-toggle inline-flex items-center gap-1.5 rounded-full border border-black/10 bg-white px-3 py-1.5 text-xs font-medium text-[#111111] transition hover:border-[#f2503f]/50 ${className}`}
    >
      <Icon
        icon={isDark ? "solar:sun-2-linear" : "solar:moon-linear"}
        className="h-3.5 w-3.5 text-[#f2503f]"
      />
      {!compact && <span>{isDark ? "Light" : "Dark"}</span>}
    </button>
  );
}

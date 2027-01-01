"use client";

import * as React from "react";
import { useTheme } from "@wb/ui/blocks/theme-provider";
import { MoonIcon, SunIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";

/** Light/dark switch (see ThemeProvider). Use inside `ThemeProvider` from `@wb/ui/blocks/theme-provider`. */
export function ThemeToggle({ className }: { className?: string }) {
  const { resolvedTheme, setTheme } = useTheme();
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      className={className}
      aria-label="Toggle theme"
      onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}
    >
      <SunIcon className="scale-100 rotate-0 transition-all dark:scale-0 dark:-rotate-90" />
      <MoonIcon className="absolute scale-0 rotate-90 transition-all dark:scale-100 dark:rotate-0" />
    </Button>
  );
}

/** The theme toggle's state for custom controls (e.g. a sidebar menu item). */
export function useThemeToggle() {
  const { resolvedTheme, setTheme } = useTheme();
  const isDark = resolvedTheme === "dark";
  return { isDark, toggle: () => setTheme(isDark ? "light" : "dark") };
}

import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/** Merge that knows the WB-DS theme tokens (DESIGN.md §1), so `text-md` vs `text-muted-foreground` or `h-control` vs `h-8` resolve correctly. */
export const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ["md"],
      spacing: ["control", "control-sm", "row", "cell", "page", "sidebar", "sidebar-rail", "rail", "inspector", "palette", "sticky"],
      container: ["sheet-md", "sheet-lg"],
      color: ["surface-inset"],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

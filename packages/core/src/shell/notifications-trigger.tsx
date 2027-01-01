import * as React from "react";
import { BellIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { cn } from "@wb/ui/lib/utils";
import { bellCount, bellLabel } from "./unread-label";

export type NotificationsTriggerProps = Omit<React.ComponentProps<typeof Button>, "children" | "aria-label"> & {
  unread: number;
};

/**
 * The bell for a page / mobile header (outside the sidebar, which is behind the menu on phones). Use it as the
 * `PopoverTrigger asChild` child: `ref` and the Radix props pass through. The unread count is in the accessible
 * name and shown on a badge; the badge is hidden from assistive tech so the count is not read twice.
 */
export function NotificationsTrigger({ unread, className, variant = "ghost", size = "icon", ...props }: NotificationsTriggerProps) {
  return (
    <Button type="button" variant={variant} size={size} aria-label={bellLabel(unread)} className={cn("relative", className)} {...props}>
      <BellIcon />
      {unread > 0 && (
        <span
          aria-hidden
          className="absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-xs font-semibold leading-none text-primary-foreground"
        >
          {bellCount(unread)}
        </span>
      )}
    </Button>
  );
}

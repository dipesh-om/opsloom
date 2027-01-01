import * as React from "react";
import { Button } from "@wb/ui/components/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@wb/ui/components/tooltip";

export type IconButtonProps = Omit<React.ComponentProps<typeof Button>, "children" | "aria-label" | "asChild"> & {
  /** Required: the accessible name and the tooltip text. */
  label: string;
  icon: React.ReactNode;
  /** Shown instead of `label` in the tooltip, e.g. a disabled reason. */
  tooltip?: React.ReactNode;
};

/** Icon-only button: `aria-label` plus a Tooltip (shown on hover and keyboard focus). Replaces `title=` on icon buttons. */
export function IconButton({ label, icon, tooltip, size = "icon", variant = "ghost", type = "button", ...props }: IconButtonProps) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button type={type} size={size} variant={variant} aria-label={label} {...props}>
          {icon}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{tooltip ?? label}</TooltipContent>
    </Tooltip>
  );
}

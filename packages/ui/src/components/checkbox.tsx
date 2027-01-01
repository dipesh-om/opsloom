"use client"

import * as React from "react"
import { cn } from "@wb/ui/lib/utils"
import { CheckIcon } from "lucide-react"
import { Checkbox as CheckboxPrimitive } from "radix-ui"

// The Radix root (role=checkbox) is a transparent 24px target (WCAG 2.5.8) with the 16px box drawn inside it;
// -m-1 keeps its layout footprint at 16px so rows do not grow. The box styles key off the root's state via the named group.
function Checkbox({
  className,
  ...props
}: React.ComponentProps<typeof CheckboxPrimitive.Root>) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      className={cn(
        "peer group/checkbox -m-1 inline-flex size-6 shrink-0 items-center justify-center rounded-sm outline-none disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:text-primary-foreground",
        className
      )}
      {...props}
    >
      <span
        data-slot="checkbox-box"
        className="pointer-events-none grid size-4 shrink-0 place-content-center rounded-sm border border-input shadow-xs transition-shadow group-focus-visible/checkbox:border-ring group-focus-visible/checkbox:ring-[3px] group-focus-visible/checkbox:ring-ring group-aria-invalid/checkbox:border-destructive group-aria-invalid/checkbox:ring-destructive/20 group-data-[state=checked]/checkbox:border-primary group-data-[state=checked]/checkbox:bg-primary dark:bg-input/30 dark:group-aria-invalid/checkbox:ring-destructive/40 dark:group-data-[state=checked]/checkbox:bg-primary"
      >
        <CheckboxPrimitive.Indicator
          data-slot="checkbox-indicator"
          className="grid place-content-center text-current transition-none"
        >
          <CheckIcon className="size-3.5" />
        </CheckboxPrimitive.Indicator>
      </span>
    </CheckboxPrimitive.Root>
  )
}

export { Checkbox }

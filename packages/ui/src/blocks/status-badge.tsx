import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@wb/ui/lib/utils";

/** One status look for the whole product: tone -subtle background, -foreground text, a dot so colour is not the only cue. */
const statusBadgeVariants = cva(
  "inline-flex w-fit shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap",
  {
    variants: {
      tone: {
        neutral: "bg-muted text-muted-foreground",
        info: "bg-info-subtle text-info-foreground",
        success: "bg-success-subtle text-success-foreground",
        warning: "bg-warning-subtle text-warning-foreground",
        danger: "bg-danger-subtle text-danger-foreground",
        "accent-2": "bg-accent-2-subtle text-accent-2-foreground",
      },
    },
    defaultVariants: { tone: "neutral" },
  },
);

export type StatusTone = NonNullable<VariantProps<typeof statusBadgeVariants>["tone"]>;

export type StatusBadgeProps = React.ComponentProps<"span"> & {
  tone?: StatusTone;
  /** Hide the dot when an icon is passed as a child. */
  dot?: boolean;
};

export function StatusBadge({ tone, dot = true, className, children, ...props }: StatusBadgeProps) {
  return (
    <span data-slot="status-badge" data-tone={tone ?? "neutral"} className={cn(statusBadgeVariants({ tone }), className)} {...props}>
      {dot && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current" />}
      {children}
    </span>
  );
}

export { statusBadgeVariants };

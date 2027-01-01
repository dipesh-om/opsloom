import * as React from "react";
import { AlertCircle, RefreshCw } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { cn } from "@wb/ui/lib/utils";

export type ErrorStateProps = {
  /** Short headline, e.g. "Couldn't load workflows". */
  title?: React.ReactNode;
  /** Cause or next step, e.g. the server message or "Check your connection". */
  description?: React.ReactNode;
  /** Pass the query's `refetch`; renders a Retry button. */
  onRetry?: () => void;
  /** Disables Retry and shows it spinning while a retry is in flight. */
  retrying?: boolean;
  /** Extra actions beside Retry, e.g. a Back link. */
  action?: React.ReactNode;
  /** `inline` is a compact row for panels and popovers. */
  variant?: "block" | "inline";
  className?: string;
};

export function ErrorState({
  title = "Something went wrong",
  description,
  onRetry,
  retrying = false,
  action,
  variant = "block",
  className,
}: ErrorStateProps) {
  const retry = onRetry && (
    <Button type="button" variant="outline" size="sm" onClick={onRetry} disabled={retrying} aria-busy={retrying}>
      <RefreshCw className={cn(retrying && "animate-spin motion-reduce:animate-none")} />
      Retry
    </Button>
  );

  if (variant === "inline") {
    return (
      <div
        role="alert"
        data-slot="error-state"
        className={cn("flex flex-wrap items-center gap-2 px-3 py-2 text-sm", className)}
      >
        <AlertCircle className="size-4 shrink-0 text-destructive" aria-hidden />
        <span className="min-w-0 break-words font-medium">{title}</span>
        {description && <span className="min-w-0 break-words text-muted-foreground">{description}</span>}
        <span className="ml-auto flex items-center gap-2">
          {retry}
          {action}
        </span>
      </div>
    );
  }

  return (
    <div
      role="alert"
      data-slot="error-state"
      className={cn("flex flex-col items-center justify-center gap-2 px-6 py-12 text-center", className)}
    >
      <div className="mb-1 flex size-10 items-center justify-center rounded-lg border border-destructive/30 bg-destructive/10 text-destructive [&_svg]:size-5">
        <AlertCircle aria-hidden />
      </div>
      <p className="text-sm font-medium">{title}</p>
      {description && <p className="max-w-sm break-words text-sm text-muted-foreground">{description}</p>}
      {(retry || action) && (
        <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
          {retry}
          {action}
        </div>
      )}
    </div>
  );
}

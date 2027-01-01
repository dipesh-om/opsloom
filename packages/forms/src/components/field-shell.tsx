import type { ReactNode } from "react";
import { AlertCircleIcon } from "lucide-react";
import { Label } from "@wb/ui/components/label";
import { cn } from "@wb/ui/lib/utils";

/**
 * The grid span of a field in FormRenderer's 6-track section grid (sm and up; one column below):
 * full → all tracks; third → 2; half → 3 (2 in a 3-column section, where it means one column); omitted → one
 * column (6 / columns).
 */
export function fieldSpanClass(width: "full" | "half" | "third" | undefined, columns: number): string {
  const cols = Math.min(Math.max(columns || 1, 1), 3);
  const span = width === "full" ? 6 : width === "third" ? 2 : width === "half" ? (cols === 3 ? 2 : 3) : 6 / cols;
  return span === 6 ? "sm:col-span-6" : span === 3 ? "sm:col-span-3" : "sm:col-span-2";
}

/** Label (+ required marker), the widget, then help text or the error. Spans columns per `width`. */
export function FieldShell({
  id,
  label,
  help,
  error,
  required,
  width,
  columns,
  className,
  children,
}: {
  id?: string;
  label?: string;
  help?: string;
  error?: string;
  required?: boolean;
  width?: "full" | "half" | "third";
  /** The section's column count (with `width`, sets the grid span inside FormRenderer's 6-track grid). */
  columns?: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("min-w-0 space-y-1.5", columns ? fieldSpanClass(width, columns) : undefined, className)} data-field={id}>
      {label && (
        <Label id={id && `${id}-label`} htmlFor={id} className="text-sm font-medium text-foreground">
          {label}
          {required && (
            <>
              <span aria-hidden className="text-destructive">
                *
              </span>
              <span className="sr-only"> (required)</span>
            </>
          )}
        </Label>
      )}
      {children}
      {help && !error && (
        <p id={id && `${id}-help`} className="text-xs text-muted-foreground">
          {help}
        </p>
      )}
      {error && (
        <p id={id && `${id}-error`} className="flex items-start gap-1 text-xs text-destructive" role="alert">
          <AlertCircleIcon className="mt-px size-3.5 shrink-0" aria-hidden />
          {error}
        </p>
      )}
    </div>
  );
}

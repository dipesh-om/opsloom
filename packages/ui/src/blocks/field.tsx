import * as React from "react";
import { cn } from "@wb/ui/lib/utils";
import { AlertCircleIcon } from "lucide-react";
import { Label } from "@wb/ui/components/label";
import { wireFieldControl } from "./field-control";

/**
 * A dense labelled form row: label, control, then help or error text. A single input / select / textarea (or
 * component) child is wired automatically: it gets an id (its own, else `htmlFor`, else a generated one) that the
 * label points at, plus `aria-describedby` and `aria-invalid` for the help / error. For a wrapper or several
 * children pass `htmlFor` = the id of the control. For React Hook Form pass `error={errors.x?.message}`.
 */
export function Field({
  label,
  htmlFor,
  help,
  error,
  required,
  className,
  children,
  aside,
}: {
  label?: React.ReactNode;
  htmlFor?: string;
  help?: React.ReactNode;
  error?: React.ReactNode;
  required?: boolean;
  className?: string;
  children: React.ReactNode;
  /** Right-aligned content on the label row (e.g. a small toggle or link). */
  aside?: React.ReactNode;
}) {
  const autoId = React.useId();
  const { id, control } = wireFieldControl(children, { htmlFor, autoId, help: !!help, error: !!error });
  return (
    <div data-slot="field" className={cn("min-w-0 space-y-1.5", className)}>
      {(label || aside) && (
        <div className="flex min-h-4 items-center justify-between gap-2">
          {label && (
            <Label htmlFor={id} className="gap-0.5 text-sm font-medium text-foreground">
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
          {aside}
        </div>
      )}
      {control}
      {error ? (
        <p id={id && `${id}-error`} role="alert" className="flex items-start gap-1 text-xs text-destructive">
          <AlertCircleIcon className="mt-px size-3.5 shrink-0" aria-hidden />
          {error}
        </p>
      ) : help ? (
        <p id={id && `${id}-help`} className="text-xs text-muted-foreground">
          {help}
        </p>
      ) : null}
    </div>
  );
}

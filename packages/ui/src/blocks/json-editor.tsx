"use client";

import * as React from "react";
import { cn } from "@wb/ui/lib/utils";
import { Textarea } from "@wb/ui/components/textarea";

function format(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "object" && !Array.isArray(v) && Object.keys(v as object).length === 0) return "";
  return JSON.stringify(v, null, 2);
}

/**
 * A JSON textarea that commits on blur, and only when the text parses. Empty text commits `null`
 * (unless `allowEmpty` is false). Shows the parse error inline. An empty object renders as empty text.
 */
export function JsonEditor({
  value,
  onCommit,
  disabled,
  placeholder,
  rows = 4,
  allowEmpty = true,
  className,
  id,
}: {
  value: unknown;
  onCommit: (value: unknown | null) => void;
  disabled?: boolean;
  placeholder?: string;
  rows?: number;
  allowEmpty?: boolean;
  className?: string;
  id?: string;
}) {
  const formatted = format(value);
  const [text, setText] = React.useState(formatted);
  const [error, setError] = React.useState<string | null>(null);
  const [seen, setSeen] = React.useState(formatted);
  if (seen !== formatted) {
    setSeen(formatted);
    setText(formatted);
    setError(null);
  }

  function commit() {
    if (!text.trim()) {
      if (!allowEmpty) return setError("Required");
      setError(null);
      if (formatted !== "") onCommit(null);
      return;
    }
    try {
      const parsed = JSON.parse(text) as unknown;
      setError(null);
      if (JSON.stringify(parsed) !== JSON.stringify(value ?? null)) onCommit(parsed);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <div className={cn("space-y-1", className)}>
      <Textarea
        id={id}
        rows={rows}
        spellCheck={false}
        value={text}
        disabled={disabled}
        placeholder={placeholder}
        aria-invalid={!!error}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        className="field-sizing-fixed min-h-0 resize-y px-2 py-1.5 font-mono text-xs md:text-xs"
      />
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

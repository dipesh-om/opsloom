"use client";

// Small pieces shared by the integrations pages: badges, text-only JSON viewer, a JSON field that reports invalid
// text, the read-only banner and a titled section. Everything that came over the wire is rendered as React text.
import * as React from "react";
import { CheckCircle2Icon, XCircleIcon } from "lucide-react";
import { cn } from "@wb/ui/lib/utils";
import { Badge } from "@wb/ui/components/badge";
import { Textarea } from "@wb/ui/components/textarea";
import { getInvalidText, setInvalidText } from "./invalid-text";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { formatNumber } from "@wb/core/format";

const METHOD_STYLE: Record<string, string> = {
  GET: "bg-success-subtle text-success-foreground",
  POST: "bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300",
  PUT: "bg-warning-subtle text-warning-foreground",
  PATCH: "bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-300",
  DELETE: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
};

export function MethodBadge({ method, className }: { method: string; className?: string }) {
  return (
    <span className={cn("inline-flex h-5 w-12 shrink-0 items-center justify-center rounded-sm font-mono text-[10px] font-semibold", METHOD_STYLE[method] ?? "bg-muted text-muted-foreground", className)}>
      {method}
    </span>
  );
}

export function OkBadge({ ok }: { ok: boolean }) {
  return ok ? (
    <Badge variant="outline" className="gap-1 border-transparent bg-success-subtle text-success-foreground">
      <CheckCircle2Icon className="size-3" />
      OK
    </Badge>
  ) : (
    <Badge variant="outline" className="gap-1 border-transparent bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300">
      <XCircleIcon className="size-3" />
      Failed
    </Badge>
  );
}

/** Only ever a state ("secret set" or not): the value is never available to show. */
export function SecretBadge({ set, ...rest }: { set: boolean } & React.ComponentProps<"span">) {
  return (
    <Badge variant="outline" className={set ? "border-transparent bg-success-subtle text-success-foreground" : "border-transparent bg-muted text-muted-foreground"} {...rest}>
      {set ? "Secret set" : "No secret"}
    </Badge>
  );
}

const JSON_CAP = 200_000;

/** Pretty JSON (or a string verbatim) as text in a mono scroll box, capped so a huge body cannot freeze the page. */
export function JsonBlock({ value, empty = "-", testId }: { value: unknown; empty?: string; testId?: string }) {
  let text = "";
  try {
    text = value === undefined ? "" : typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "");
  } catch {
    text = "";
  }
  const capped = text.length > JSON_CAP;
  return (
    <>
      <pre data-testid={testId} className="max-h-80 overflow-auto rounded-md border bg-muted/40 p-2 font-mono text-[11px] leading-relaxed break-all whitespace-pre-wrap">
        {text ? (capped ? text.slice(0, JSON_CAP) : text) : <span className="text-muted-foreground">{empty}</span>}
      </pre>
      {capped && <p className="text-[11px] text-muted-foreground">Shown up to {formatNumber(JSON_CAP)} characters.</p>}
    </>
  );
}

export function ReadOnlyBanner({ children }: { children: React.ReactNode }) {
  return (
    <p data-testid="read-only-banner" className="border-b bg-muted/40 px-4 py-2 text-xs text-muted-foreground">
      {children}
    </p>
  );
}

export function PanelSection({ title, description, right, children }: { title: string; description?: string; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="space-y-3 border-b p-4 last:border-b-0">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className={sectionTitleClass}>{title}</h3>
          {description && <p className="text-xs text-muted-foreground">{description}</p>}
        </div>
        {right}
      </div>
      {children}
    </section>
  );
}

// null, undefined and {} all read as "nothing typed".
const jsonText = (v: unknown) =>
  v === null || v === undefined || (typeof v === "object" && !Array.isArray(v) && Object.keys(v as object).length === 0) ? "" : JSON.stringify(v, null, 2);

function checkJson(text: string, accept?: (value: unknown) => string | null): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "Not valid JSON";
  }
  return accept?.(parsed) ?? null;
}

/**
 * Editable JSON text: valid text is committed as it is typed (blank commits `null`), invalid text stays with its error
 * and is reported through `onInvalid` so the page counts it as unsaved and blocks saving and testing.
 */
export function JsonField({ label, value, onCommit, onInvalid, disabled, rows = 4, placeholder, accept, holdKey, resetKey, required }: {
  label: string;
  value: unknown;
  onCommit: (value: unknown) => void;
  onInvalid: (invalid: boolean) => void;
  disabled?: boolean;
  rows?: number;
  placeholder?: string;
  /** Extra check on a parsed value; returns an error text or null. */
  accept?: (value: unknown) => string | null;
  /** The draft key: the last invalid text is kept under it above unmounts and restored (still invalid) on return. */
  holdKey?: string;
  /** Bumped by the page on Discard: the field drops its text (even invalid text) and shows `value` again. */
  resetKey?: number;
  /** Blank is an error ("Enter a JSON value") instead of `null`, and `{}` and `null` are shown as they are, not as blank. */
  required?: boolean;
}) {
  const asText = required ? (v: unknown) => (v === undefined ? "" : (JSON.stringify(v, null, 2) ?? "")) : jsonText;
  const shown = asText(value);
  const [heldText] = React.useState(() => (holdKey ? getInvalidText(holdKey, label) : undefined));
  const [text, setText] = React.useState(heldText ?? shown);
  const [error, setError] = React.useState<string | null>(() => (heldText === undefined ? null : checkJson(heldText, accept)));
  const [seenReset, setSeenReset] = React.useState(resetKey);
  if (seenReset !== resetKey) {
    setSeenReset(resetKey);
    setText(shown);
    setError(null);
    if (holdKey) setInvalidText(holdKey, label, null);
  }
  const [seen, setSeen] = React.useState(shown);
  if (seen !== shown) {
    setSeen(shown);
    // A value changed from outside (Discard, a save): show it unless the text already means the same value.
    let same = false;
    try {
      same = asText(text.trim() === "" ? (required ? undefined : null) : JSON.parse(text)) === shown;
    } catch {
      same = false;
    }
    if (!same) {
      setText(shown);
      setError(null);
      if (holdKey) setInvalidText(holdKey, label, null);
    }
  }
  const invalid = error !== null;
  React.useEffect(() => {
    onInvalid(invalid);
    return () => onInvalid(false);
  }, [invalid, onInvalid]);
  return (
    <div className="space-y-1">
      <Textarea
        aria-label={label}
        aria-invalid={invalid || undefined}
        rows={rows}
        spellCheck={false}
        disabled={disabled}
        placeholder={placeholder}
        className="min-h-0 font-mono text-xs md:text-xs"
        value={text}
        onChange={(e) => {
          const t = e.target.value;
          setText(t);
          if (t.trim() === "") {
            const bad = required ? "Enter a JSON value" : null;
            setError(bad);
            if (holdKey) setInvalidText(holdKey, label, bad === null ? null : t);
            if (bad === null) onCommit(null);
            return;
          }
          const bad = checkJson(t, accept);
          setError(bad);
          if (holdKey) setInvalidText(holdKey, label, bad === null ? null : t);
          if (bad === null) onCommit(JSON.parse(t) as unknown);
        }}
      />
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

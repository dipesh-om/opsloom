"use client";

import * as React from "react";
import { Textarea } from "@wb/ui/components/textarea";
import { jsonTabText, parseJsonTab, type DraftFields } from "./draft-state";

/**
 * The whole definition as JSON (inputs, params, body, output, tests). Commits on blur when the text parses; the shape
 * itself is judged by `validateRule` and shows as problems. Follows edits made in the form.
 */
export function JsonTab({ fields, editable, onChange }: { fields: DraftFields; editable: boolean; onChange: (patch: Partial<DraftFields>) => void }) {
  const canonical = jsonTabText(fields);
  const [text, setText] = React.useState(canonical);
  const [seen, setSeen] = React.useState(canonical);
  const [error, setError] = React.useState<string | null>(null);
  if (seen !== canonical) {
    setSeen(canonical);
    setText(canonical);
    setError(null);
  }
  function commit() {
    if (text === canonical) return;
    const r = parseJsonTab(text);
    if (!r.ok) return setError(r.error);
    setError(null);
    onChange(r.patch);
  }
  return (
    <div className="space-y-1.5">
      <Textarea
        data-testid="rule-json"
        aria-label="Rule definition (JSON)"
        aria-invalid={error ? true : undefined}
        className="min-h-96 font-mono text-xs"
        spellCheck={false}
        readOnly={!editable}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
      />
      {error ? (
        <p data-testid="rule-json-error" role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">Changes apply when you leave the field.</p>
      )}
    </div>
  );
}

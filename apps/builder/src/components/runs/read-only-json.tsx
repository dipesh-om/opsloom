"use client";

import { JsonEditor } from "@wb/ui/blocks/json-editor";

/**
 * A value as JSON, read-only (the editor, disabled: React escapes it, and nothing is ever interpreted as markup).
 * `id` ties it to a visible label.
 */
export function ReadOnlyJson({ id, value, rows = 6 }: { id: string; value: unknown; rows?: number }) {
  return <JsonEditor id={id} value={value} disabled rows={rows} onCommit={() => {}} className="font-mono text-xs" />;
}

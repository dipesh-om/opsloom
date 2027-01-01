"use client";

import type * as React from "react";
import { Button } from "@wb/ui/components/button";
import { StatusIcon, STATUS_TEXT } from "./action-problems";
import { plainMessage, type ChecklistItem } from "./checklist";
import { dedupeItems } from "./preview-state";

/**
 * "What will this do?" (spec D5): the dry run's checklist, shown only on request. It is a preview: it never changes whether
 * the action button can be pressed, and a press always asks the server afresh.
 */
export function ActionPreview({ items, checking, disabled, onCheck, ref }: { items: ChecklistItem[] | null; checking: boolean; disabled?: boolean; onCheck: () => void; ref?: React.Ref<HTMLDivElement> }) {
  return (
    <div ref={ref} tabIndex={-1} aria-live="polite" className="space-y-2 outline-none">
      {checking && !items && <p className="text-sm text-muted-foreground">Checking…</p>}
      {items && (
        <ul aria-label="Checklist" className="space-y-1.5">
          {dedupeItems(items).map((it, i) => (
            <li key={`${it.stage}-${it.key ?? ""}-${i}`} data-status={it.status} className="flex items-start gap-2 text-sm">
              <StatusIcon status={it.status} />
              <span className="sr-only">{STATUS_TEXT[it.status]}: </span>
              <span>
                <span className="font-medium">{it.label}</span>
                {it.showKey && it.key && <span className="ml-1 font-mono text-xs text-muted-foreground">{it.key}</span>}
                {it.message && <span className="text-muted-foreground"> {plainMessage(it.message)}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
      <Button type="button" variant="outline" size="sm" onClick={onCheck} disabled={checking || disabled}>
        {checking ? "Checking…" : "Check again"}
      </Button>
    </div>
  );
}

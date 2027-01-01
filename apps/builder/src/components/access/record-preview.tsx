"use client";

import { LockIcon } from "lucide-react";
import type { CellValue, ColumnDTO, ExplainResult, RowDTO, TableDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { knownTransitions, previewActions, transitionAllowed, transitionWhy, viewAsColumns } from "./view-as";
import { WhyPopover } from "./why-popover";
import { sectionTitleClass } from "@wb/ui/lib/typography";

/** A cell as plain text. Never HTML: React escapes it, and no cell is ever rendered through an HTML sink. */
export function cellText(v: CellValue | undefined): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.map((x) => cellText(x as CellValue)).join(", ");
  const o = v as unknown as Record<string, unknown>;
  for (const k of ["label", "name", "displayId", "title"]) if (typeof o[k] === "string") return o[k] as string;
  return JSON.stringify(v);
}

/**
 * One record as the subject sees it: fields per `viewAsColumns` (read-only ones locked), and each bound workflow's
 * status actions per `previewActions`. READ-ONLY: fields are text, the action buttons are inert (`disabled`, no
 * handler) and only show whether the subject could take them. `explain` is for this row (`rowId`).
 */
export function RecordPreview({ table, row, explain }: { table: TableDTO; row: RowDTO; explain: ExplainResult }) {
  const columns = viewAsColumns(table.columns.filter((c: ColumnDTO) => !c.deletedAt && !c.hidden), explain.access);
  return (
    <section className="space-y-3 rounded-lg border bg-background p-3" data-testid="record-preview" aria-label={`Record ${row.displayId}`}>
      <h3 className={sectionTitleClass}>{row.displayId}</h3>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
        {columns.map((c) => (
          <div key={c.id} className="contents" data-testid={`record-field-${c.key}`}>
            <dt className="text-muted-foreground">
              {c.label}
              {c.readOnly && <LockIcon aria-label={`${c.label} is read-only`} className="ml-1 inline size-3" />}
            </dt>
            <dd>{cellText(Object.hasOwn(row.values, c.key) ? row.values[c.key] : Object.hasOwn(row.values, c.id) ? row.values[c.id] : undefined)}</dd>
          </div>
        ))}
      </dl>
      {table.workflows.map((b) => {
        // OPEN INTERFACE QUESTION: explain reasons carry no workflow id, so extra keys are merged only for a single bound workflow.
        const bound = table.workflows.length;
        const actions = previewActions(explain.access, b.workflowId, knownTransitions(explain, bound));
        if (actions.length === 0) return null;
        return (
          <div key={b.id} className="flex flex-wrap items-center gap-2" data-testid="record-actions">
            {actions.map((raw) => {
              const a = { ...raw, allowed: transitionAllowed(explain, raw.key, raw.enabled, bound) };
              return (
                <span key={a.key} className="inline-flex items-center gap-1">
                  {/* Inert on purpose: this preview never runs a transition. */}
                  <Button type="button" size="sm" variant="outline" disabled aria-disabled="true" data-enabled={a.allowed} data-testid={`record-action-${a.key}`}>
                    {a.key}
                  </Button>
                  <span className="text-xs text-muted-foreground" data-testid={`record-action-state-${a.key}`}>
                    {a.allowed ? "Would be allowed" : "Not allowed"}
                  </span>
                  {!a.allowed && <WhyPopover text={transitionWhy(explain, a.key, bound)} label={`${a.key} is unavailable`} />}
                </span>
              );
            })}
          </div>
        );
      })}
    </section>
  );
}

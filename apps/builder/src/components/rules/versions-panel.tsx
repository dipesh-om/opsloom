"use client";

// Versions: the published and retired versions with retire, and a text diff of any two (a version number or the draft).
import * as React from "react";
import type { RuleVersionDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { describeError } from "@/lib/errors";
import { useDiff, useRetire } from "@/lib/rules-api";
import { canRetire, diffText } from "./rule-text.ts";
import { useWorkspaceToday } from "./use-today.ts";
import { sectionTitleClass } from "@wb/ui/lib/typography";

const label = (v: string) => (v === "draft" ? "Draft" : `v${v}`);

export function VersionsPanel({ ruleId, versions, hasDraft, canPublish, archived }: { ruleId: string; versions: RuleVersionDTO[]; hasDraft: boolean; canPublish: boolean; archived: boolean }) {
  const list = (Array.isArray(versions) ? versions : []).filter((v) => v && typeof v.versionNo === "number");
  const options = [...(hasDraft ? ["draft"] : []), ...list.map((v) => String(v.versionNo))];
  const { today } = useWorkspaceToday();
  const [pickedA, setA] = React.useState<string>("");
  const [pickedB, setB] = React.useState<string>("");
  // A side set to 'draft' is dropped when the draft disappears (after a publish).
  const a = pickedA === "draft" && !hasDraft ? "" : pickedA;
  const b = pickedB === "draft" && !hasDraft ? "" : pickedB;
  const diff = useDiff(ruleId, a || undefined, b || undefined);
  const retire = useRetire(ruleId);
  const [retireError, setRetireError] = React.useState<string | null>(null);
  const text = diffText(diff.data);

  return (
    <section data-testid="rule-versions" aria-label="Versions" className="space-y-2 rounded-md border p-3">
      <h3 className={sectionTitleClass}>Versions</h3>
      {list.length === 0 ? <p className="text-xs text-muted-foreground">Nothing is published yet.</p> : null}
      <ul className="space-y-1 text-xs">
        {list.map((v) => (
          <li key={v.id} data-testid="rule-version" data-status={v.status} className="flex items-baseline gap-2">
            <span className="font-medium">v{v.versionNo}</span>
            <span className="text-muted-foreground">{v.status}{v.effectiveFrom ? ` · from ${v.effectiveFrom}` : ""}</span>
            {canPublish && !archived && canRetire(v, today) ? (
              <Button size="sm" variant="ghost" className="ml-auto h-6 px-2 text-xs" data-testid="rule-version-retire" disabled={retire.isPending} onClick={() => {
                setRetireError(null);
                retire.mutate(v.versionNo as number, { onError: (e) => setRetireError(describeError(e).title) });
              }}>
                Retire
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {retireError ? <p role="alert" className="text-xs text-destructive">{retireError}</p> : null}
      {options.length >= 2 ? (
        <div className="space-y-1 text-xs">
          <div className="flex items-center gap-2">
            <select aria-label="Diff from" data-testid="rule-diff-a" className="h-7 rounded-md border bg-background px-1" value={a} onChange={(e) => setA(e.target.value)}>
              <option value="">From...</option>
              {options.map((o) => <option key={o} value={o}>{label(o)}</option>)}
            </select>
            <span>to</span>
            <select aria-label="Diff to" data-testid="rule-diff-b" className="h-7 rounded-md border bg-background px-1" value={b} onChange={(e) => setB(e.target.value)}>
              <option value="">To...</option>
              {options.map((o) => <option key={o} value={o}>{label(o)}</option>)}
            </select>
          </div>
          {diff.isError ? <p role="alert" className="text-destructive">{describeError(diff.error).title}</p> : null}
          {diff.data ? (
            <pre data-testid="rule-diff" className="max-h-64 overflow-auto whitespace-pre-wrap rounded-sm bg-muted/40 p-2 font-mono">{text || "No differences."}</pre>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

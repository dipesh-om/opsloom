"use client";

import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ColumnDTO, RenameColumnRequest, RenameColumnResult, TableDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Field } from "@wb/ui/blocks/field";
import { Input } from "@wb/ui/components/input";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { blockerLines, columnKeyProblem, dependentLines, renameInvalidations, renameRefusal } from "./rename-column";

/** "Rename key": the key change is previewed (dry run lists what else names the key) and applied only after that preview. */
export function RenameColumnDialog({ table, column, open, onOpenChange }: { table: TableDTO; column: ColumnDTO; open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <RenameForm table={table} column={column} onDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function RenameForm({ table, column, onDone }: { table: TableDTO; column: ColumnDTO; onDone: () => void }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const [key, setKey] = React.useState(column.key);
  const [plan, setPlan] = React.useState<RenameColumnResult | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const taken = table.columns.filter((c) => !c.deletedAt && c.id !== column.id).map((c) => c.key);
  const problem = columnKeyProblem(key, column.key, taken);
  const call = (dryRun: boolean) => platform.post<RenameColumnResult>(`/v1/columns/${column.id}/rename`, { key, dryRun } satisfies RenameColumnRequest);

  const preview = useMutation({
    mutationFn: () => call(true),
    onSuccess: setPlan,
    onError: (e) => setError(renameRefusal(e) ?? describeError(e).title),
  });
  const apply = useMutation({
    mutationFn: () => call(false),
    onSuccess: async () => {
      await Promise.all(renameInvalidations(table.workspaceId, table.id).map((queryKey) => queryClient.invalidateQueries({ queryKey })));
      onDone();
    },
    onError: (e) => setError(renameRefusal(e) ?? describeError(e).title),
  });
  const busy = preview.isPending || apply.isPending;
  const lines = plan ? dependentLines(plan.dependents) : [];
  const blocked = plan ? blockerLines(plan.blockers) : [];

  return (
    <form
      className="space-y-4"
      aria-busy={busy}
      onSubmit={(e) => {
        e.preventDefault();
        if (busy) return;
        if (plan) {
          if (blocked.length === 0) apply.mutate();
        }
        else if (key !== column.key && problem === null) preview.mutate();
      }}
    >
      <DialogHeader>
        <DialogTitle>Rename key</DialogTitle>
        <DialogDescription>Changes the key of {column.label} and every place that names it. The values stay as they are.</DialogDescription>
      </DialogHeader>
      <Field label="Column key" htmlFor={`rename-column-${column.id}`} error={problem ?? error}>
        <Input
          id={`rename-column-${column.id}`}
          value={key}
          className="font-mono"
          readOnly={busy}
          onChange={(e) => {
            setKey(e.target.value);
            setPlan(null);
            setError(null);
          }}
        />
      </Field>
      {plan && (
        <div role="status" data-testid="rename-column-plan" className="space-y-1 rounded-md border p-3 text-sm">
          {blocked.length > 0 && (
            <div role="alert" data-testid="rename-column-blockers" className="space-y-1 rounded-md border border-destructive p-2 text-destructive">
              <p className="font-medium">The rename cannot go ahead yet:</p>
              {blocked.map((l) => (
                <p key={l} className="text-xs">
                  {l}
                </p>
              ))}
            </div>
          )}
          <p className="font-medium">{lines.length === 0 ? "Nothing else refers to the old key." : "These will change with the key:"}</p>
          {lines.map((l) => (
            <p key={l} className="text-xs">
              {l}
            </p>
          ))}
        </div>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy || key === column.key || problem !== null || blocked.length > 0}>
          {plan ? `Rename to ${plan.key}` : "Preview"}
        </Button>
      </DialogFooter>
    </form>
  );
}

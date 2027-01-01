"use client";

import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { COLUMN_TYPES, type ChangeColumnTypeRequest, type ChangeColumnTypeResult, type ColumnDTO, type ColumnOptions, type ColumnType, type TableDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Label } from "@wb/ui/components/label";
import { asPlatformError, describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { COLUMN_TYPE_SETTINGS, checkChoices } from "./column-settings";
import { OptionsEditor } from "./options-editor";
import { countLabel, previewMatches, refusalPreview, refusalText, typeChangeView, type PreviewKey } from "./type-change";
import { TypePicker } from "./type-picker";

/** Changes a column's type: always a dry run first, then Convert (with `forceNull` only if ticked). */
export function TypeChangeDialog({ table, column, open, onOpenChange }: { table: TableDTO; column: ColumnDTO; open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <TypeChangeForm table={table} column={column} onDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function TypeChangeForm({ table, column, onDone }: { table: TableDTO; column: ColumnDTO; onDone: () => void }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const [type, setType] = React.useState<ColumnType>(column.type);
  const [options, setOptions] = React.useState<ColumnOptions>({ choices: column.options.choices });
  // The preview carries the selection it was made for; Convert applies that selection, never the current one.
  const [preview, setPreview] = React.useState<{ key: PreviewKey; result: ChangeColumnTypeResult } | null>(null);
  const [forceNull, setForceNull] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const takesChoices = COLUMN_TYPE_SETTINGS[type].includes("choices");
  const current: PreviewKey = { type, ...(takesChoices ? { choices: options.choices ?? [] } : {}) };

  const currentRef = React.useRef(current);
  React.useEffect(() => {
    currentRef.current = current;
  });

  const request = (key: PreviewKey, dryRun: boolean): ChangeColumnTypeRequest => ({
    type: key.type as ColumnType,
    ...(key.choices ? { options: { choices: key.choices } } : {}),
    dryRun,
    ...(!dryRun && forceNull ? { forceNull: true } : {}),
  });
  const send = (key: PreviewKey, dryRun: boolean) => platform.post<ChangeColumnTypeResult>(`/v1/columns/${column.id}/change-type`, request(key, dryRun));
  const label = (t: string) => (COLUMN_TYPES.has(t) ? COLUMN_TYPES.get(t).label : t);
  const errorText = (e: unknown, key: PreviewKey) => {
    const err = asPlatformError(e);
    return refusalText(err?.code, err?.details, describeError(e).title, label(column.type), label(key.type));
  };

  const dryRun = useMutation({
    mutationFn: (key: PreviewKey) => send(key, true).then((result) => ({ key, result })),
    // A response for a superseded selection is dropped; one that is kept carries its key, which Convert applies.
    onSuccess: (p) => {
      if (!previewMatches(p.key, currentRef.current)) return;
      setPreview(p);
      setForceNull(false);
      setError(null);
    },
    onError: (e, key) => {
      if (previewMatches(key, currentRef.current)) setError(errorText(e, key));
    },
  });
  const convert = useMutation({
    mutationFn: (key: PreviewKey) => send(key, false),
    onSuccess: async (r) => {
      await queryClient.invalidateQueries({ queryKey: qk.table(table.id) });
      if (r.warnings.includes("backfill_queued")) toast.message("Conversion started; the column changes type when it finishes");
      onDone();
    },
    onError: (e, key) => {
      const err = asPlatformError(e);
      // Rows changed since the preview: show the rows that fail now and require a fresh choice.
      const fresh = preview && refusalPreview(err?.code, err?.details, preview.result);
      if (fresh) {
        setPreview({ key, result: fresh });
        setForceNull(false);
      }
      setError(errorText(e, key));
    },
  });

  // Any edit invalidates the preview: what is applied is always what was last previewed.
  function reset() {
    setPreview(null);
    setForceNull(false);
    setError(null);
  }
  function pick(t: ColumnType) {
    if (t === type) return;
    setType(t);
    reset();
    // A select target needs its options first (Preview button); every other type previews at once.
    if (!COLUMN_TYPE_SETTINGS[t].includes("choices")) dryRun.mutate({ type: t });
  }
  const shown = preview && previewMatches(preview.key, current) ? preview : null;
  const view = shown ? typeChangeView(shown.result) : null;
  const choicesCheck = takesChoices ? checkChoices(options.choices ?? []) : null;
  // Clearing values fails on a required column (the cleared cells would break `not null`), so it is not offered there.
  const canForce = !column.required;
  const canConvert = !!shown && !!view && (view.canApply || (canForce && forceNull)) && !convert.isPending && !dryRun.isPending && type !== column.type;

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (canConvert && shown) convert.mutate(shown.key);
      }}
    >
      <DialogHeader>
        <DialogTitle>Change type</DialogTitle>
        <DialogDescription>
          {column.label} is {COLUMN_TYPES.get(column.type).label}. Pick a new type to preview the conversion before anything changes.
        </DialogDescription>
      </DialogHeader>
      <TypePicker value={type} onChange={pick} />
      {takesChoices && (
        <>
          <OptionsEditor choices={options.choices ?? []} onChange={(choices) => { setOptions({ choices }); reset(); }} error={choicesCheck && !choicesCheck.ok && options.choices?.length ? choicesCheck.message : undefined} />
          <Button type="button" variant="outline" size="sm" disabled={!choicesCheck?.ok || dryRun.isPending} onClick={() => dryRun.mutate(current)}>
            Preview
          </Button>
        </>
      )}
      {dryRun.isPending && <p className="text-sm text-muted-foreground">Checking the values…</p>}
      {view && shown && (
        <div className="space-y-2 rounded-md border p-3 text-sm">
          <p>{shown.result.rowCount === 1 ? "1 row" : `${shown.result.rowCount} rows`} in this table.</p>
          {view.warnLarge && (
            <p className="text-warning-foreground">
              This table is large. The conversion runs in the background and the column keeps its old type until it finishes.
            </p>
          )}
          {view.needsForceNull ? (
            <>
              <p className="font-medium text-destructive">{countLabel(view.sample.length, "row", "rows")} can&apos;t be converted</p>
              <ul className="max-h-40 overflow-y-auto font-mono text-xs">
                {view.sample.map((f) => (
                  <li key={f.rowId}>{typeof f.value === "string" ? f.value : JSON.stringify(f.value)}</li>
                ))}
              </ul>
              {canForce ? (
                <div className="flex items-center gap-2">
                  <Checkbox id="force-null" checked={forceNull} onCheckedChange={(c) => setForceNull(c === true)} />
                  <Label htmlFor="force-null" className="text-sm">
                    Clear values that can&apos;t be converted
                  </Label>
                </div>
              ) : (
                <p className="text-muted-foreground">
                  {column.label} is required, so these values can&apos;t be cleared. Fix them first, or make the column optional.
                </p>
              )}
            </>
          ) : (
            <p>Every value converts.</p>
          )}
        </div>
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={!canConvert}>
          Convert
        </Button>
      </DialogFooter>
    </form>
  );
}

"use client";

// Table settings: "Config data". A config-data table holds rows a package carries between workspaces (levels, categories, pricing tiers).
// Needs a row key column (what identifies a row across workspaces); personal, masked and file columns keep it off. The server checks again.
import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { TableDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Field } from "@wb/ui/blocks/field";
import { nativeSelectClass } from "@wb/ui/lib/native-select";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { asPlatformError, describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { configDataRefusal, configDataRequest, configDataView, rowKeyChangePending } from "./config-data";

export function ConfigDataPanel({ table, canEdit }: { table: TableDTO; canEdit: boolean }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const view = configDataView(table);
  const [picked, setPicked] = React.useState<string>(view.rowKeyId ?? "");
  const [error, setError] = React.useState<string | null>(null);
  const editable = canEdit && table.archivedAt === null;

  const save = useMutation({
    mutationFn: (body: NonNullable<ReturnType<typeof configDataRequest>>) => platform.patch<TableDTO>(`/v1/tables/${table.id}`, body),
    onSuccess: async () => {
      setError(null);
      await queryClient.invalidateQueries({ queryKey: qk.table(table.id) });
    },
    onError: (e) => {
      const d = asPlatformError(e)?.details;
      const reason = typeof d === "object" && d !== null && "reason" in d ? (d as { reason: unknown }).reason : null;
      setError(configDataRefusal(reason) ?? describeError(e).title);
    },
  });

  const apply = (on: boolean, rowKeyId: string | null) => {
    const body = configDataRequest(table, { on, rowKeyId });
    if (body) save.mutate(body);
  };
  const blocked = !view.on && view.blockers.length > 0;
  const confirming = rowKeyChangePending(table, picked);
  const hintId = `config-hint-${table.id}`;
  const reasonIds = view.blockers.map((b) => `${hintId}-${b.code}`);
  const describedBy = [...(!view.on && picked === "" && !blocked ? [hintId] : []), ...(!view.on ? reasonIds : [])].join(" ") || undefined;
  const disabled = !editable || save.isPending;

  return (
    <section className="max-w-3xl space-y-3 rounded-md border p-3" data-testid="config-data-panel">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className={sectionTitleClass}>Config data</h3>
          <p className="text-sm text-muted-foreground">
            Rows of this table travel with the workspace&apos;s configuration (levels, categories, price tiers). Don&apos;t use it for customer or operational records.
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant={view.on ? "outline" : "default"}
          aria-label={view.on ? "Config data: turn off" : "Config data: turn on"}
          data-testid="config-data-toggle"
          disabled={disabled || (blocked && !view.on) || (!view.on && picked === "")}
          aria-describedby={describedBy}
          onClick={() => apply(!view.on, !view.on ? picked : null)}
        >
          {view.on ? "Turn off" : "Turn on"}
        </Button>
      </div>
      <Field label="Row key column" htmlFor={`config-key-${table.id}`}>
        <select
          id={`config-key-${table.id}`}
          data-testid="config-data-key"
          className={`${nativeSelectClass} w-full max-w-xs`}
          value={picked}
          disabled={disabled}
          aria-describedby={describedBy}
          onChange={(e) => setPicked(e.target.value)}
        >
          <option value="">Pick a column…</option>
          {view.keyCandidates.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label}
            </option>
          ))}
        </select>
      </Field>
      {confirming ? (
        <div className="space-y-2 rounded-md border border-dashed p-2" data-testid="config-data-key-confirm">
          <p className="text-sm">
            Changing the row key changes how every row of this table is matched when a package is applied. The new column must be filled and different on every row, and
            required and unique.
          </p>
          <div className="flex gap-2">
            <Button type="button" size="sm" disabled={disabled} data-testid="config-data-key-save" onClick={() => apply(true, picked)}>
              Change row key
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={disabled} data-testid="config-data-key-cancel" onClick={() => setPicked(view.rowKeyId ?? "")}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
      {!view.on && picked === "" && !blocked ? <p id={hintId} className="text-xs text-muted-foreground">Pick the column that identifies a row, then turn it on.</p> : null}
      {!view.on
        ? view.blockers.map((b) => (
            <p key={b.code} id={`${hintId}-${b.code}`} className="text-xs text-muted-foreground" data-testid="config-data-blocker" data-code={b.code}>
              {b.message}
            </p>
          ))
        : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive" data-testid="config-data-error">
          {error}
        </p>
      ) : null}
      {!editable ? <p className="text-xs text-muted-foreground">{table.archivedAt ? "This table is archived." : "Changing this needs the Manage tables permission."}</p> : null}
    </section>
  );
}

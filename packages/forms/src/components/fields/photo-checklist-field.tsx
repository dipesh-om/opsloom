"use client";

import * as React from "react";
import { useFormState } from "react-hook-form";
import type { PhotoChecklistValue } from "@wb/types";
import { usePlatform } from "@wb/core/platform/react";
import { fieldRules } from "../../logic/types";
import { blockersOf, UPLOADING_MESSAGE } from "../form-blockers";
import { useFormFiles } from "../file-context";
import { fileTarget } from "../file-target";
import { useFormRuntime } from "../form-runtime";
import { loadCompare } from "../photo-checklist/checklist-model";
import { PhotoChecklistInput, pendingStore, type UploadStatus } from "../photo-checklist/photo-checklist-input";
import { formPendingScope, shouldDropFormCopies } from "../photo-checklist/form-scope";
import { uploadPhoto } from "../photo-checklist/upload-photo";
import type { FieldWidgetProps } from "../types";

/**
 * photo_checklist: the column's checklist (groups and shots come from the column, never from the form) with photo upload
 * through the form's file target. While a photo is uploading the form's submit is held back (see `form-blockers.ts`), and
 * the lines still to do show until the checklist is complete. With `rules.compare` the earlier checklist of the same row
 * shows read-only, read through the host (`panelData.readCompare`); when that read gives nothing, nothing is shown.
 */
export function PhotoChecklistField({ field, value, onChange, mode, required, path, workspaceId }: FieldWidgetProps) {
  const platform = usePlatform();
  const files = useFormFiles();
  const runtime = useFormRuntime();
  const rules = fieldRules(field);
  const options = rules.checklist;
  const target = fileTarget(files, field);
  const editable = mode === "edit" && !field.read_only && !!target;
  const [baseline] = React.useState(() => (value as PhotoChecklistValue | null | undefined) ?? null); // what the field opened with
  const blockers = runtime ? blockersOf(runtime.form) : undefined;

  const [compare, setCompare] = React.useState<PhotoChecklistValue | null>(null);
  const compareKey = rules.compare && field.column ? JSON.stringify([rules.compare, field.column]) : "";
  const readCompare = runtime?.panelData?.readCompare;
  React.useEffect(() => {
    if (!compareKey) return;
    const [c, column] = JSON.parse(compareKey) as [{ statusColumn: string; steps: string[] }, string];
    let live = true;
    void loadCompare(readCompare, { statusColumn: c.statusColumn, steps: c.steps, column }).then((v) => live && setCompare(v));
    return () => {
      live = false;
    };
  }, [compareKey, readCompare]);

  // the form's submit waits while photos upload
  const onStatus = React.useCallback((s: UploadStatus) => blockers?.set(path, s.pending > 0 ? UPLOADING_MESSAGE : null), [blockers, path]);
  React.useEffect(() => () => blockers?.set(path, null), [blockers, path]);

  const device = target && files?.userId ? { userId: files.userId, workspaceId, scope: formPendingScope(files.userId, workspaceId, target.tableId, target.rowId, target.columnId, path) } : null;
  // The device copies are a safety net for a reload or crash: drop them once the form is submitted and when it is left unsubmitted.
  const submitted = useFormState({ control: runtime?.form.control }).isSubmitSuccessful;
  const scope = device?.scope ?? null;
  React.useEffect(() => {
    if (scope && shouldDropFormCopies({ unmounted: false, submitted })) void pendingStore()?.removeScope(scope).catch(() => undefined);
  }, [scope, submitted]);
  React.useEffect(() => {
    if (!scope) return;
    return () => {
      if (shouldDropFormCopies({ unmounted: true, submitted: false })) void pendingStore()?.removeScope(scope).catch(() => undefined);
    };
  }, [scope]);

  if (!options) return <p className="text-sm text-muted-foreground">This checklist is not configured.</p>;
  if (mode === "edit" && !field.read_only && !target) return <p className="text-xs text-muted-foreground">Photos cannot be added from this form.</p>;

  return (
    <PhotoChecklistInput
      name={field.column ?? field.key}
      options={options}
      value={(value as PhotoChecklistValue | null | undefined) ?? null}
      baseline={baseline}
      compare={compare}
      editable={editable}
      required={required}
      showShortfalls={editable}
      target={target}
      device={device}
      upload={(file, _shotId, signal) => (target ? uploadPhoto(platform, target, file, signal) : Promise.reject(new Error("The upload failed.")))}
      onChange={onChange}
      onStatus={onStatus}
    />
  );
}

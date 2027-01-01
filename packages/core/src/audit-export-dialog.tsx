"use client";

import * as React from "react";
import { toast } from "sonner";
import { DownloadIcon } from "lucide-react";
import type { AuditExportFormat } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@wb/ui/components/dialog";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Field } from "@wb/ui/blocks/field";
import { usePlatform } from "./platform/react";
import { AUDIT_EXPORT_MAX_ROWS, auditExportRequest, auditRangeEnd, auditRangeError, defaultAuditRange, toLocalInput, type AuditExportFilters } from "./audit-export";
import { saveBlob } from "./files";

export interface AuditExportDialogProps {
  /** The export route: `/v1/platform/audit/export` or `/v1/workspaces/:ws/audit/export`. */
  path: string;
  /** The viewer's current filters; the export uses the same ones. */
  filters: AuditExportFilters;
  /** The file name when the server sends none. */
  fallbackName: string;
}

/** "Export": pick the (required) date range and a format, then the rows matching the viewer's filters are downloaded as a file. */
export function AuditExportDialog({ path, filters, fallbackName }: AuditExportDialogProps) {
  const [open, setOpen] = React.useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm" className="min-h-11 sm:min-h-8">
          <DownloadIcon /> Export
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <ExportForm path={path} filters={filters} fallbackName={fallbackName} onDone={() => setOpen(false)} />
      </DialogContent>
    </Dialog>
  );
}

function ExportForm({ path, filters, fallbackName, onDone }: AuditExportDialogProps & { onDone(): void }) {
  const platform = usePlatform();
  const [range, setRange] = React.useState(defaultAuditRange);
  const [toEdited, setToEdited] = React.useState(false);
  const [format, setFormat] = React.useState<AuditExportFormat>("csv");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  // an end the user did not touch is "until now": it is the next minute at Download, so From is checked against that
  const rangeError = auditRangeError(range.from, toEdited ? range.to : toLocalInput(auditRangeEnd(range, false)));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (rangeError || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { blob, filename } = await platform.getBlob(path, auditExportRequest(filters, range, toEdited, format));
      saveBlob(blob, filename ?? `${fallbackName}.${format}`);
      toast.success("Export ready", { description: filename ?? undefined });
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "The export failed.");
      setBusy(false);
    }
  }

  const active = Object.entries(filters).filter(([, v]) => v !== undefined && v.trim() !== "");
  return (
    <form onSubmit={submit} className="grid gap-4">
      <DialogHeader>
        <DialogTitle>Export audit log</DialogTitle>
        <DialogDescription>
          Downloads every entry in the range that matches the filters on this page{active.length ? ` (${active.map(([k]) => k).join(", ")})` : ""}, newest first. The export is itself recorded in the audit log.
        </DialogDescription>
      </DialogHeader>
      <Field label="From (your local time)" htmlFor="audit-export-from" required>
        <Input id="audit-export-from" type="datetime-local" className="min-h-11 sm:min-h-9" value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} />
      </Field>
      <Field label="To (your local time)" htmlFor="audit-export-to" required help={toEdited ? undefined : "Until now unless you change it."} error={rangeError && range.from && range.to ? rangeError : undefined}>
        <Input id="audit-export-to" type="datetime-local" className="min-h-11 sm:min-h-9" value={range.to} onChange={(e) => { setToEdited(true); setRange({ ...range, to: e.target.value }); }} />
      </Field>
      <Field label="Format" htmlFor="audit-export-format" help={`At most ${AUDIT_EXPORT_MAX_ROWS.toLocaleString("en-US")} rows; narrow the range or the filters for more. The file is held in memory while it downloads.`}>
        <Select value={format} onValueChange={(v) => setFormat(v as AuditExportFormat)}>
          <SelectTrigger id="audit-export-format" aria-describedby="audit-export-format-help" className="w-full data-[size=default]:h-11 sm:data-[size=default]:h-9">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="csv">CSV</SelectItem>
            <SelectItem value="jsonl">JSON Lines</SelectItem>
          </SelectContent>
        </Select>
      </Field>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" className="min-h-11 sm:min-h-8" onClick={onDone} disabled={busy}>
          Cancel
        </Button>
        <Button type="submit" className="min-h-11 sm:min-h-8" disabled={!!rangeError || busy} aria-busy={busy}>
          {busy ? "Exporting…" : "Download"}
        </Button>
      </DialogFooter>
    </form>
  );
}

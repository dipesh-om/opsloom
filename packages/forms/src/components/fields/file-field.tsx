"use client";

import * as React from "react";
import { FileIcon, Loader2Icon, UploadIcon, XIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { formatFileSize, openStoredFile, uploadFieldFile, type StoredFile } from "@wb/core/files";
import { usePlatform } from "@wb/core/platform/react";
import { errorMessage } from "@wb/core/errors";
import { dash, readCls } from "./shared";
import { fieldRules } from "../../logic/types";
import { useFormFiles } from "../file-context";
import { fileTarget } from "../file-target";
import type { FieldWidgetProps } from "../types";

/**
 * file: uploads through the table-files route for the field's bound column and the form's row (see `FormFiles`); the value
 * is an array of {path, name, size, mime}. A field with no upload target (unbound, or a host with no row) cannot upload.
 */
export function FileField({ field, value, onChange, error, mode, describedBy, id }: FieldWidgetProps) {
  const platform = usePlatform();
  const target = fileTarget(useFormFiles(), field);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const [busy, setBusy] = React.useState(false);
  const [localError, setLocalError] = React.useState<string | null>(null);
  const files = Array.isArray(value) ? (value as StoredFile[]) : [];
  const maxFiles = fieldRules(field).max_files ?? 1;
  const accept = fieldRules(field).accept;
  const maxSizeMb = fieldRules(field).max_size_mb;

  const list = (removable: boolean) => (
    <ul className="space-y-1">
      {files.map((f, i) => (
        <li key={f.path ?? i} className="flex items-center gap-2 text-sm">
          <FileIcon className="size-3.5 shrink-0 text-muted-foreground" />
          {target?.persisted ? (
            <button type="button" className="min-w-0 truncate text-primary hover:underline" onClick={() => void openStoredFile(platform, { ...target, path: f.path })}>
              {f.name}
            </button>
          ) : (
            <span className="min-w-0 truncate" title={target ? "Available to open once the record is saved" : undefined}>
              {f.name}
            </span>
          )}
          <span className="shrink-0 text-xs text-muted-foreground">{formatFileSize(f.size ?? 0)}</span>
          {removable && (
            <button
              type="button"
              aria-label={`Remove ${f.name}`}
              className="ml-auto flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent"
              onClick={() => onChange(files.filter((_, idx) => idx !== i))}
            >
              <XIcon className="size-3.5" />
            </button>
          )}
        </li>
      ))}
    </ul>
  );

  if (mode === "read") return files.length === 0 ? <p className={readCls}>{dash(null)}</p> : <div className="py-1">{list(false)}</div>;

  async function handleFiles(fileList: FileList | null) {
    if (!fileList || fileList.length === 0 || !target) return;
    setLocalError(null);
    const incoming = Array.from(fileList);
    if (files.length + incoming.length > maxFiles) return setLocalError(`At most ${maxFiles} files`);
    for (const f of incoming) {
      if (maxSizeMb !== undefined && f.size / 1048576 > maxSizeMb) return setLocalError("File is too large");
      if (accept && accept.length > 0 && !accept.some((pre) => f.type.startsWith(pre))) return setLocalError("File type not allowed");
    }
    setBusy(true);
    const uploaded: StoredFile[] = [];
    for (const f of incoming) {
      try {
        uploaded.push(await uploadFieldFile(platform, target.tableId, target.rowId, target.columnId, f));
      } catch (e) {
        setLocalError(errorMessage(e));
      }
    }
    setBusy(false);
    if (inputRef.current) inputRef.current.value = "";
    if (uploaded.length > 0) onChange([...files, ...uploaded]);
  }

  return (
    <div className="space-y-1.5">
      {files.length > 0 && list(!field.read_only)}
      {!field.read_only && !target && <p className="text-xs text-muted-foreground">Files cannot be uploaded from this form.</p>}
      {!field.read_only && !!target && files.length < maxFiles && (
        <>
          <input
            ref={inputRef}
            id={`${id}-input`}
            type="file"
            className="hidden"
            multiple={maxFiles > 1}
            accept={accept?.join(",")}
            onChange={(e) => handleFiles(e.target.files)}
          />
          <Button
            id={id}
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            aria-invalid={!!error}
            aria-describedby={describedBy}
            onClick={() => inputRef.current?.click()}
          >
            {busy ? <Loader2Icon className="animate-spin" /> : <UploadIcon />}
            {busy ? "Uploading…" : maxFiles > 1 ? "Upload files" : "Upload file"}
          </Button>
        </>
      )}
      {localError && <p className="text-xs text-destructive">{localError}</p>}
    </div>
  );
}

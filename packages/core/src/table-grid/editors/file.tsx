"use client";

import * as React from "react";
import { FileIcon, UploadIcon, XIcon } from "lucide-react";
import { allowedMimes, FILE_LIMITS, isMimeAllowed, PlatformHttpError, type ColumnDTO, type FileRef, type SignedUploadDTO } from "@wb/types";
import type { CellEditorProps } from "@wb/ui/blocks/data-grid";
import { Button } from "@wb/ui/components/button";
import { uploadSigned } from "../../storage-upload";
import { usePlatform } from "../../platform/react";
import { EditorPopover } from "./shell";

/**
 * Files of one cell: chips with a remove button, and an upload button. An upload asks the server for a signed upload
 * URL (`POST /v1/tables/:id/files/upload-url`, which checks edit access) and POSTs the bytes as a form to the signed GCS policy (`uploadSigned`);
 * files over 25 MB are refused before any request. Done saves the list, Escape discards changes.
 */
export function FileEditor({
  tableId,
  rowId,
  column,
  value,
  onCommit,
  onCancel,
}: CellEditorProps & { tableId: string; rowId: string; column: ColumnDTO }) {
  const platform = usePlatform();
  const [files, setFiles] = React.useState<FileRef[]>(Array.isArray(value) ? (value as FileRef[]) : []);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const done = React.useRef(false);

  /** Saves the list; `false` while an upload is running (the popover then stays open until it has finished). */
  const commit = (): boolean => {
    if (done.current) return true;
    if (busy) return false;
    done.current = true;
    onCommit(files.length ? files : null, "down");
    return true;
  };

  const upload = async (file: File) => {
    setError(null);
    if (file.size > FILE_LIMITS.maxBytes) {
      setError(`This file is over ${Math.round(FILE_LIMITS.maxBytes / (1024 * 1024))} MB.`);
      return;
    }
    if (file.name.length > FILE_LIMITS.maxName) {
      setError(`File names can be at most ${FILE_LIMITS.maxName} characters.`);
      return;
    }
    if (!isMimeAllowed(file.type, file.name)) {
      setError("This file type is not allowed.");
      return;
    }
    setBusy(true);
    try {
      const mime = file.type;
      const signed = await platform.post<SignedUploadDTO>(`/v1/tables/${tableId}/files/upload-url`, {
        columnId: column.id,
        rowId,
        name: file.name,
        size: file.size,
        mime,
      });
      await uploadSigned(signed, file);
      setFiles((f) => [...f, { path: signed.path, name: file.name, size: file.size, mime }]);
    } catch (err) {
      setError(err instanceof PlatformHttpError ? err.message : "The upload failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <EditorPopover onDismiss={commit} onEscape={onCancel} width="w-72">
      <div className="space-y-2 p-2">
        {files.length === 0 && <p className="text-sm text-muted-foreground">No files</p>}
        <ul className="space-y-1">
          {files.map((f) => (
            <li key={f.path} className="flex items-center gap-1.5 text-sm">
              <FileIcon className="size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{f.name}</span>
              <button
                type="button"
                aria-label={`Remove ${f.name}`}
                className="flex size-6 items-center justify-center rounded-sm hover:bg-accent"
                onClick={() => setFiles((all) => all.filter((x) => x.path !== f.path))}
              >
                <XIcon className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
        <div className="flex items-center justify-between gap-2">
          <Button variant="outline" size="xs" disabled={busy} asChild>
            <label className="cursor-pointer">
              <UploadIcon /> {busy ? "Uploading…" : "Upload"}
              <input
                type="file"
                accept={allowedMimes().join(",")}
                className="sr-only"
                disabled={busy}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (f) void upload(f);
                }}
              />
            </label>
          </Button>
          <Button size="xs" disabled={busy} onClick={commit}>
            Done
          </Button>
        </div>
      </div>
    </EditorPopover>
  );
}

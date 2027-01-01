"use client";

import * as React from "react";
import { DownloadIcon, PaperclipIcon, UploadIcon } from "lucide-react";
import { useMutation } from "@tanstack/react-query";
import { allowedMimes, PlatformHttpError, type AttachmentDTO, type AttachmentUploadUrlRequest, type RegisterAttachmentRequest, type SignedUploadDTO } from "@wb/types";
import { formatFileSize } from "@wb/core/files";
import { collabErrorMessage, validateUpload } from "@wb/core/record/collab";
import { usePlatform } from "@wb/core/platform/react";
import { uploadSigned } from "@wb/core/storage-upload";
import type { PlatformClient } from "@wb/core/platform/client";
import { Button } from "@wb/ui/components/button";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { useOps } from "@/components/ops-context";
import { AttachmentThumb } from "./attachment-thumb";
import { ConfirmDelete } from "./confirm-delete";
import { useInvalidateRow, useMembers } from "./collab-data";
import { xhrFetch } from "./xhr-fetch";
import { formatDateTime } from "@wb/core/format";

type Upload = { key: number; name: string; progress: number; started: boolean };


/** Asks for a short-lived download URL (`GET /v1/attachments/:id/download-url`) and saves the file under its own name. */
export async function downloadAttachment(platform: PlatformClient, id: string, name: string): Promise<void> {
  const { url } = await platform.get<{ url: string; expiresAt: string }>(`/v1/attachments/${id}/download-url`);
  const a = document.createElement("a");
  // storage answers `?download=<name>` with Content-Disposition: attachment, so a cross-origin link still downloads.
  // The server already adds it; set (never append) so a second `download` parameter cannot make Storage answer 400.
  const target = new URL(url);
  target.searchParams.set("download", name);
  a.href = target.toString();
  a.download = name;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Files attached to the row: upload (25 MB max, names up to 255), download, delete (uploader or admin; the server decides). */
export function AttachmentsTab({ tableId, rowId, attachments, canEdit, readOnly = false }: { tableId: string; rowId: string; attachments: AttachmentDTO[]; canEdit: boolean; readOnly?: boolean }) {
  const platform = usePlatform();
  const { userId, role } = useOps();
  const { nameOf } = useMembers();
  const invalidate = useInvalidateRow(tableId, rowId);
  const [error, setError] = React.useState<string | null>(null);
  const input = React.useRef<HTMLInputElement>(null);

  // Files go up one at a time (a phone on 3G/4G should not split its bandwidth), each with its own progress and Cancel.
  const [uploads, setUploads] = React.useState<Upload[]>([]);
  const [announcement, setAnnouncement] = React.useState("");
  const aborts = React.useRef(new Map<number, AbortController>());
  const nextKey = React.useRef(0);
  React.useEffect(() => {
    const live = aborts.current;
    return () => live.forEach((c) => c.abort());
  }, []);
  const patch = (key: number, p: Partial<Upload>) => setUploads((u) => u.map((x) => (x.key === key ? { ...x, ...p } : x)));
  const uploadFile = async (file: File, key: number) => {
    const ac = aborts.current.get(key)!;
    const stop = () => {
      if (ac.signal.aborted) throw new DOMException("Aborted", "AbortError");
    };
    // Once the bytes are stored the attachment is registered even if Cancel arrives now: a stored file with no record would be orphaned.
    let registering = false;
    try {
      stop();
      const invalid = validateUpload(file);
      if (invalid) throw new Error(invalid);
      patch(key, { started: true });
      const meta: AttachmentUploadUrlRequest = { name: file.name, size: file.size, mime: file.type };
      const signed = await platform.post<SignedUploadDTO>(`/v1/tables/${tableId}/rows/${rowId}/attachments/upload-url`, meta);
      stop();
      await uploadSigned(signed, file, xhrFetch((f) => patch(key, { progress: f }), ac.signal));
      stop();
      registering = true;
      const reg: RegisterAttachmentRequest = { path: signed.path, ...meta };
      await platform.post<AttachmentDTO>(`/v1/tables/${tableId}/rows/${rowId}/attachments`, reg);
      void invalidate();
      setAnnouncement(`Uploaded ${file.name}`);
    } catch (err) {
      if (ac.signal.aborted && !registering) setAnnouncement(`Cancelled ${file.name}`);
      else setError((prev) => [prev, `${file.name}: ${err instanceof Error && !(err instanceof PlatformHttpError) ? err.message : collabErrorMessage(err)}`].filter(Boolean).join(" · "));
    } finally {
      aborts.current.delete(key);
      setUploads((u) => u.filter((x) => x.key !== key));
    }
  };
  const addFiles = (files: File[]) => {
    setError(null);
    const queued = files.map((file) => {
      const key = nextKey.current++;
      aborts.current.set(key, new AbortController());
      return { file, key };
    });
    setUploads((u) => [...u, ...queued.map(({ file, key }) => ({ key, name: file.name, progress: 0, started: false }))]);
    void (async () => {
      for (const { file, key } of queued) await uploadFile(file, key);
    })();
  };
  const remove = useMutation({
    mutationFn: (id: string) => platform.del(`/v1/attachments/${id}`),
    onMutate: () => setError(null),
    onSuccess: () => void invalidate(),
    onError: (err) => setError(collabErrorMessage(err)),
  });
  const download = useMutation({
    mutationFn: (a: AttachmentDTO) => downloadAttachment(platform, a.id, a.name),
    onMutate: () => setError(null),
    onError: (err) => setError(collabErrorMessage(err)),
  });

  return (
    <div className="space-y-3 p-3">
      {canEdit && (
        <div className="flex items-center gap-3">
          <Button type="button" variant="outline" size="sm" onClick={() => input.current?.click()}>
            <UploadIcon /> Upload files
          </Button>
          <input
            ref={input}
            type="file"
            aria-label="Attach a file"
            multiple
            className="sr-only"
            accept={allowedMimes().join(",")}
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = "";
              if (files.length) addFiles(files);
            }}
          />
          <span className="text-xs text-muted-foreground">Up to 25 MB per file.</span>
        </div>
      )}
      {uploads.length > 0 && (
        <ul aria-label="Uploads" className="space-y-2">
          {uploads.map((u) => (
            <li key={u.key} data-testid="upload" className="flex items-center gap-3 text-sm">
              <span className="min-w-0 flex-1 space-y-1">
                <span className="block truncate">{u.name}</span>
                {u.started ? (
                  <span role="progressbar" aria-label={`Uploading ${u.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(u.progress * 100)} className="block h-1.5 overflow-hidden rounded-full bg-muted">
                    <span className="block h-full bg-primary transition-[width]" style={{ width: `${Math.round(u.progress * 100)}%` }} />
                  </span>
                ) : (
                  <span className="block text-xs text-muted-foreground">Waiting…</span>
                )}
              </span>
              <Button type="button" variant="ghost" size="sm" aria-label={`Cancel upload of ${u.name}`} onClick={() => aborts.current.get(u.key)?.abort()}>
                Cancel
              </Button>
            </li>
          ))}
        </ul>
      )}
      <p role="status" className="sr-only">{announcement}</p>
      <p role="alert" className="min-h-4 text-xs text-destructive">
        {error}
      </p>
      {attachments.length === 0 ? (
        <EmptyState icon={<PaperclipIcon />} title="No attachments" description="Files attached to this record appear here." />
      ) : (
        <ul className="divide-y rounded-md border" aria-label="Attachments">
          {attachments.map((a) => (
            <li key={a.id} className="flex items-center gap-3 px-3 py-2 text-sm" data-testid="attachment">
              <AttachmentThumb attachment={a} />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{a.name}</span>
                <span className="block text-xs text-muted-foreground">
                  {formatFileSize(a.size)} · {nameOf(a.uploadedBy)} · {formatDateTime(a.createdAt)}
                </span>
              </span>
              <Button type="button" variant="ghost" size="sm" aria-label={`Download ${a.name}`} disabled={download.isPending} onClick={() => download.mutate(a)}>
                <DownloadIcon /> Download
              </Button>
              {!readOnly && (role === "owner" || role === "admin" || (canEdit && a.uploadedBy === userId)) && (
                <ConfirmDelete label={`Delete ${a.name}`} title={`Delete ${a.name}?`} description="The file will be removed from this record for everyone. This cannot be undone." disabled={remove.isPending} onConfirm={() => remove.mutate(a.id)} />
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
